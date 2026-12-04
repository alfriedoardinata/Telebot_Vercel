-- Additive migration for the audited gtc_ database. Run in STAGING first.
-- Existing payment/trial/wallet/manual finish functions are not replaced.
begin;
create table if not exists public.gtc_auto_jobs (
 request_id uuid primary key references public.gtc_manual_checks(id),
 state text not null default 'queued' check(state in ('queued','running','manual','done')),
 lease_token uuid, lease_until timestamptz,
 attempts integer not null default 0 check(attempts>=0),
 last_error text, created_at timestamptz not null default now()
);
create table if not exists public.gtc_check_deliveries (
 request_id uuid primary key references public.gtc_manual_checks(id),
 state text not null default 'pending' check(state in ('pending','sending','sent','manual')),
 lease_token uuid, lease_until timestamptz,
 attempts integer not null default 0 check(attempts>=0),
 created_at timestamptz not null default now()
);
alter table public.gtc_auto_jobs enable row level security;
alter table public.gtc_check_deliveries enable row level security;
revoke all on public.gtc_auto_jobs,public.gtc_check_deliveries from public,anon,authenticated;
grant all on public.gtc_auto_jobs,public.gtc_check_deliveries to service_role;

create or replace function public.gtc_queue_auto_check(p_id uuid)
returns boolean language plpgsql security definer set search_path=public as $$
begin
 perform 1 from gtc_manual_checks where id=p_id and status='pending' for update;
 if not found then return false; end if;
 insert into gtc_auto_jobs(request_id) values(p_id) on conflict do nothing;
 return true;
end; $$;

create or replace function public.gtc_claim_auto_check(p_telegram_id bigint default null)
returns jsonb language plpgsql security definer set search_path=public as $$
declare j gtc_auto_jobs%rowtype; v_check gtc_manual_checks%rowtype;
begin
 update gtc_auto_jobs a set state='done',lease_token=null,lease_until=null
 from gtc_manual_checks c where c.id=a.request_id and c.status<>'pending'
   and a.state in ('queued','running');
 update gtc_auto_jobs set state='manual',last_error='attempts_exhausted',lease_token=null,lease_until=null
 where attempts>=2 and (state='queued' or (state='running' and lease_until<now()));
 select a.* into j from gtc_auto_jobs a join gtc_manual_checks c on c.id=a.request_id
 where c.status='pending' and (p_telegram_id is null or c.telegram_id=p_telegram_id)
   and a.attempts<2 and (a.state='queued' or (a.state='running' and a.lease_until<now()))
 order by a.created_at,a.request_id for update of a skip locked limit 1;
 if not found then return null; end if;
 update gtc_auto_jobs set state='running',attempts=attempts+1,
   lease_token=gen_random_uuid(),lease_until=now()+interval '90 seconds'
 where request_id=j.request_id returning * into j;
 select * into v_check from gtc_manual_checks where id=j.request_id;
 return jsonb_build_object('id',j.request_id,'lease',j.lease_token,'phone',v_check.phone_e164);
end; $$;

create or replace function public.gtc_fail_auto_check(p_id uuid,p_lease uuid,p_reason text,p_retry boolean)
returns boolean language plpgsql security definer set search_path=public as $$
begin
 update gtc_auto_jobs set state=case when p_retry and attempts<2 then 'queued' else 'manual' end,
   lease_token=null,lease_until=null,
   last_error=case when p_reason in ('auth','timeout','network','empty_result','invalid_result','provider') then p_reason else 'provider' end
 where request_id=p_id and state='running' and lease_token=p_lease and lease_until>now();
 return found;
end; $$;

create or replace function public.gtc_complete_auto_check(p_id uuid,p_lease uuid,p_result text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare j gtc_auto_jobs%rowtype; v_check gtc_manual_checks%rowtype; outcome jsonb;
begin
 select * into j from gtc_auto_jobs where request_id=p_id for update;
 if not found or j.state<>'running' or j.lease_token is distinct from p_lease or j.lease_until<=now() then
   return jsonb_build_object('status','stale');
 end if;
 -- Audited RPC performs wallet lock, free quota/1000 debit, result and ledger
 -- atomically. This outer transaction also includes the unique delivery record.
 outcome:=gtc_finish_manual_check(p_id,p_result);
 if outcome->>'status' in ('completed','already_completed') then
   update gtc_auto_jobs set state='done',lease_token=null,lease_until=null,last_error=null where request_id=p_id;
   select * into v_check from gtc_manual_checks where id=p_id;
   if v_check.delivery_status<>'sent' then
     insert into gtc_check_deliveries(request_id) values(p_id) on conflict do nothing;
   end if;
 else
   update gtc_auto_jobs set state='manual',lease_token=null,lease_until=null,last_error=left(outcome->>'status',32) where request_id=p_id;
 end if;
 return outcome;
end; $$;

create or replace function public.gtc_claim_check_delivery(p_telegram_id bigint default null)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_delivery gtc_check_deliveries%rowtype; v_check gtc_manual_checks%rowtype;
begin
 update gtc_check_deliveries d set state='sent',lease_token=null,lease_until=null
 from gtc_manual_checks c where c.id=d.request_id and c.delivery_status='sent' and d.state<>'sent';
 update gtc_check_deliveries set state='manual',lease_token=null,lease_until=null
 where attempts>=5 and (state='pending' or (state='sending' and lease_until<now()));
 select a.* into v_delivery from gtc_check_deliveries a join gtc_manual_checks c on c.id=a.request_id
 where c.status='completed' and c.delivery_status<>'sent'
   and (p_telegram_id is null or c.telegram_id=p_telegram_id)
   and a.attempts<5 and (a.state='pending' or (a.state='sending' and a.lease_until<now()))
 order by a.created_at,a.request_id for update of a skip locked limit 1;
 if not found then return null; end if;
 update gtc_check_deliveries set state='sending',attempts=attempts+1,
   lease_token=gen_random_uuid(),lease_until=now()+interval '90 seconds'
 where request_id=v_delivery.request_id returning * into v_delivery;
 select * into v_check from gtc_manual_checks where id=v_delivery.request_id;
 return jsonb_build_object('id',v_delivery.request_id,'lease',v_delivery.lease_token,'telegram_id',v_check.telegram_id,
   'phone',v_check.phone_e164,'result',v_check.result_text,'charged_idr',v_check.charged_idr,'used_free_check',v_check.used_free_check);
end; $$;

create or replace function public.gtc_ack_check_delivery(p_id uuid,p_lease uuid,p_sent boolean)
returns boolean language plpgsql security definer set search_path=public as $$
begin
 update gtc_check_deliveries set state=case when p_sent then 'sent' when attempts>=5 then 'manual' else 'pending' end,
   lease_token=null,lease_until=null
 where request_id=p_id and state='sending' and lease_token=p_lease and lease_until>now();
 if not found then return false; end if;
 if p_sent then update gtc_manual_checks set delivery_status='sent' where id=p_id; end if;
 return true;
end; $$;

revoke all on function public.gtc_queue_auto_check(uuid) from public,anon,authenticated;
revoke all on function public.gtc_claim_auto_check(bigint) from public,anon,authenticated;
revoke all on function public.gtc_fail_auto_check(uuid,uuid,text,boolean) from public,anon,authenticated;
revoke all on function public.gtc_complete_auto_check(uuid,uuid,text) from public,anon,authenticated;
revoke all on function public.gtc_claim_check_delivery(bigint) from public,anon,authenticated;
revoke all on function public.gtc_ack_check_delivery(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.gtc_queue_auto_check(uuid),public.gtc_claim_auto_check(bigint),
 public.gtc_fail_auto_check(uuid,uuid,text,boolean),public.gtc_complete_auto_check(uuid,uuid,text),
 public.gtc_claim_check_delivery(bigint),public.gtc_ack_check_delivery(uuid,uuid,boolean) to service_role;
commit;
