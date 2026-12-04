-- Monthly admin alert after 30 successfully completed bot checks.
-- Usage is based on gtc_manual_checks.completed_at in Asia/Bangkok time.
-- This is a bot-side count, not the provider's official quota balance.
begin;

create table if not exists public.gtc_check_usage_monthly (
  period_start date primary key,
  completed_count integer not null default 0 check (completed_count >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.gtc_check_usage_events (
  request_id uuid primary key references public.gtc_manual_checks(id) on delete cascade,
  period_start date not null references public.gtc_check_usage_monthly(period_start),
  completed_at timestamptz not null
);

create table if not exists public.gtc_check_usage_alerts (
  period_start date primary key references public.gtc_check_usage_monthly(period_start),
  threshold integer not null default 30 check (threshold > 0),
  completed_count integer not null check (completed_count >= 30),
  state text not null default 'pending' check (state in ('pending','sending','sent','manual')),
  attempts integer not null default 0 check (attempts >= 0),
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

alter table public.gtc_check_usage_monthly enable row level security;
alter table public.gtc_check_usage_events enable row level security;
alter table public.gtc_check_usage_alerts enable row level security;
revoke all on public.gtc_check_usage_monthly, public.gtc_check_usage_events,
  public.gtc_check_usage_alerts from public, anon, authenticated;
grant all on public.gtc_check_usage_monthly, public.gtc_check_usage_events,
  public.gtc_check_usage_alerts to service_role;

-- One-time backfill for completed checks from the current Bangkok calendar month.
do $$
declare
  v_month_start date := date_trunc('month', now() at time zone 'Asia/Bangkok')::date;
  v_count integer;
begin
  insert into public.gtc_check_usage_monthly(period_start, completed_count)
  values (v_month_start, 0) on conflict (period_start) do nothing;

  insert into public.gtc_check_usage_events(request_id, period_start, completed_at)
  select c.id, v_month_start, c.completed_at
  from public.gtc_manual_checks c
  where c.status = 'completed'
    and c.completed_at is not null
    and (c.completed_at at time zone 'Asia/Bangkok')::date >= v_month_start
    and (c.completed_at at time zone 'Asia/Bangkok')::date < (v_month_start + interval '1 month')::date
  on conflict (request_id) do nothing;

  select count(*)::integer into v_count
  from public.gtc_check_usage_events e where e.period_start = v_month_start;

  update public.gtc_check_usage_monthly
  set completed_count = v_count, updated_at = now()
  where period_start = v_month_start;

  insert into public.gtc_check_usage_alerts(period_start, threshold, completed_count)
  select v_month_start, 30, v_count where v_count >= 30
  on conflict (period_start) do nothing;
end;
$$;

create or replace function public.gtc_register_check_usage(p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_completed_at timestamptz;
  v_period_start date;
  v_count integer;
  v_inserted uuid;
begin
  select c.completed_at into v_completed_at
  from public.gtc_manual_checks c
  where c.id = p_request_id and c.status = 'completed';
  if not found or v_completed_at is null then
    return jsonb_build_object('status', 'not_completed');
  end if;

  v_period_start := date_trunc('month', v_completed_at at time zone 'Asia/Bangkok')::date;
  insert into public.gtc_check_usage_monthly(period_start, completed_count)
  values (v_period_start, 0) on conflict (period_start) do nothing;

  -- Serialize increments per month, including concurrent automatic/manual completions.
  perform 1 from public.gtc_check_usage_monthly
  where period_start = v_period_start for update;

  insert into public.gtc_check_usage_events(request_id, period_start, completed_at)
  values (p_request_id, v_period_start, v_completed_at)
  on conflict (request_id) do nothing
  returning request_id into v_inserted;

  if v_inserted is not null then
    update public.gtc_check_usage_monthly
    set completed_count = completed_count + 1, updated_at = now()
    where period_start = v_period_start
    returning completed_count into v_count;
  else
    select m.completed_count into v_count
    from public.gtc_check_usage_monthly m where m.period_start = v_period_start;
  end if;

  if v_count >= 30 then
    insert into public.gtc_check_usage_alerts(period_start, threshold, completed_count)
    values (v_period_start, 30, v_count)
    on conflict (period_start) do nothing;
  end if;

  return jsonb_build_object('status', 'recorded', 'period_start', v_period_start,
    'completed_count', v_count, 'alert_threshold', 30);
end;
$$;

create or replace function public.gtc_claim_check_usage_alert()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_alert public.gtc_check_usage_alerts%rowtype;
begin
  update public.gtc_check_usage_alerts
  set state = 'manual', lease_token = null, lease_until = null
  where attempts >= 5 and (state = 'pending' or (state = 'sending' and lease_until < now()));

  select * into v_alert from public.gtc_check_usage_alerts a
  where a.attempts < 5
    and (a.state = 'pending' or (a.state = 'sending' and a.lease_until < now()))
  order by a.period_start
  for update skip locked limit 1;
  if not found then return null; end if;

  update public.gtc_check_usage_alerts
  set state = 'sending', attempts = attempts + 1,
      lease_token = gen_random_uuid(), lease_until = now() + interval '90 seconds'
  where period_start = v_alert.period_start
  returning * into v_alert;

  return jsonb_build_object('period_start', v_alert.period_start,
    'completed_count', v_alert.completed_count, 'threshold', v_alert.threshold,
    'lease', v_alert.lease_token);
end;
$$;

create or replace function public.gtc_ack_check_usage_alert(
  p_period_start date, p_lease uuid, p_sent boolean
)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update public.gtc_check_usage_alerts
  set state = case when p_sent then 'sent' when attempts >= 5 then 'manual' else 'pending' end,
      lease_token = null, lease_until = null,
      sent_at = case when p_sent then now() else sent_at end
  where period_start = p_period_start and state = 'sending'
    and lease_token = p_lease and lease_until > now();
  return found;
end;
$$;

revoke all on function public.gtc_register_check_usage(uuid) from public, anon, authenticated;
revoke all on function public.gtc_claim_check_usage_alert() from public, anon, authenticated;
revoke all on function public.gtc_ack_check_usage_alert(date, uuid, boolean) from public, anon, authenticated;
grant execute on function public.gtc_register_check_usage(uuid),
  public.gtc_claim_check_usage_alert(),
  public.gtc_ack_check_usage_alert(date, uuid, boolean) to service_role;

commit;
