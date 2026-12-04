-- Additive migration for split standard/instant check workers.
-- Run once after 20261023_auto_queue.sql has been applied.
begin;

alter table public.gtc_auto_jobs
  add column if not exists mode text not null default 'standard',
  add column if not exists fallback_at timestamptz,
  add column if not exists fallback_notice_pending boolean not null default false;

do $$ begin
  alter table public.gtc_auto_jobs add constraint gtc_auto_jobs_mode_check
    check (mode in ('standard','instant'));
exception when duplicate_object then null;
end $$;

create index if not exists gtc_auto_jobs_mode_queue_idx
  on public.gtc_auto_jobs(mode,state,created_at);

create or replace function public.gtc_queue_auto_check_instant(p_id uuid)
returns boolean language plpgsql security definer set search_path=public as $$
declare v_state text; v_mode text;
begin
  perform 1 from public.gtc_manual_checks where id=p_id and status='pending' for update;
  if not found then return false; end if;
  insert into public.gtc_auto_jobs(request_id,mode,fallback_at)
    values(p_id,'instant',now()+interval '60 seconds') on conflict(request_id) do nothing;
  select state,mode into v_state,v_mode from public.gtc_auto_jobs where request_id=p_id;
  return found and v_mode='instant' and v_state in ('queued','running','done');
end;
$$;

-- Standard worker also promotes unclaimed or expired instant jobs after 60 seconds.
create or replace function public.gtc_claim_auto_check(p_telegram_id bigint default null)
returns jsonb language plpgsql security definer set search_path=public as $$
declare j public.gtc_auto_jobs%rowtype; v_check public.gtc_manual_checks%rowtype; v_fallback boolean;
begin
  update public.gtc_auto_jobs a set state='done',lease_token=null,lease_until=null
    from public.gtc_manual_checks c where c.id=a.request_id and c.status<>'pending'
      and a.state in ('queued','running');

  update public.gtc_auto_jobs set mode='standard',state='queued',lease_token=null,lease_until=null,
      fallback_at=null,fallback_notice_pending=true,last_error='panel_unavailable'
    where mode='instant' and fallback_at<=now() and attempts<2
      and (state='queued' or (state='running' and lease_until<now()));

  update public.gtc_auto_jobs set state='manual',lease_token=null,lease_until=null,
      last_error=case when mode='instant' then 'panel_unavailable' else 'attempts_exhausted' end
    where attempts>=2 and (state='queued' or (state='running' and lease_until<now()));

  select a.* into j from public.gtc_auto_jobs a join public.gtc_manual_checks c on c.id=a.request_id
    where c.status='pending' and a.mode='standard'
      and (p_telegram_id is null or c.telegram_id=p_telegram_id)
      and a.attempts<2 and (a.state='queued' or (a.state='running' and a.lease_until<now()))
    order by a.created_at,a.request_id for update of a skip locked limit 1;
  if not found then return null; end if;

  v_fallback:=j.fallback_notice_pending;
  update public.gtc_auto_jobs set state='running',attempts=attempts+1,
      lease_token=gen_random_uuid(),lease_until=now()+interval '90 seconds',
      fallback_notice_pending=false
    where request_id=j.request_id returning * into j;
  select * into v_check from public.gtc_manual_checks where id=j.request_id;
  return jsonb_build_object('id',j.request_id,'lease',j.lease_token,'phone',v_check.phone_e164,
    'telegram_id',v_check.telegram_id,'fallback',v_fallback);
end;
$$;

create or replace function public.gtc_claim_auto_check_instant(p_telegram_id bigint default null)
returns jsonb language plpgsql security definer set search_path=public as $$
declare j public.gtc_auto_jobs%rowtype; v_check public.gtc_manual_checks%rowtype;
begin
  update public.gtc_auto_jobs a set state='done',lease_token=null,lease_until=null
    from public.gtc_manual_checks c where c.id=a.request_id and c.status<>'pending'
      and a.state in ('queued','running');

  update public.gtc_auto_jobs set state='manual',lease_token=null,lease_until=null,last_error='attempts_exhausted'
    where mode='instant' and attempts>=2
      and (state='queued' or (state='running' and lease_until<now()));

  select a.* into j from public.gtc_auto_jobs a join public.gtc_manual_checks c on c.id=a.request_id
    where c.status='pending' and a.mode='instant'
      and (p_telegram_id is null or c.telegram_id=p_telegram_id)
      and a.attempts<2 and (a.state='queued' or (a.state='running' and a.lease_until<now()))
    order by a.created_at,a.request_id for update of a skip locked limit 1;
  if not found then return null; end if;

  update public.gtc_auto_jobs set state='running',attempts=attempts+1,
      lease_token=gen_random_uuid(),lease_until=now()+interval '90 seconds'
    where request_id=j.request_id returning * into j;
  select * into v_check from public.gtc_manual_checks where id=j.request_id;
  return jsonb_build_object('id',j.request_id,'lease',j.lease_token,'phone',v_check.phone_e164,
    'telegram_id',v_check.telegram_id,'fallback',false);
end;
$$;

revoke all on function public.gtc_queue_auto_check_instant(uuid) from public,anon,authenticated;
revoke all on function public.gtc_claim_auto_check(bigint) from public,anon,authenticated;
revoke all on function public.gtc_claim_auto_check_instant(bigint) from public,anon,authenticated;
grant execute on function public.gtc_queue_auto_check_instant(uuid),
  public.gtc_claim_auto_check(bigint),public.gtc_claim_auto_check_instant(bigint) to service_role;

commit;
