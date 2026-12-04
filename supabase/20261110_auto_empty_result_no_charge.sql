-- Complete validated empty-tag lookups without charging or consuming free quota.
-- Can also finalize an earlier pending request whose auto job was moved to
-- manual with last_error='empty_result'.
begin;

create or replace function public.gtc_complete_empty_auto_check_no_charge(
  p_id uuid,
  p_lease uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path=public
as $$
declare
  j public.gtc_auto_jobs%rowtype;
  c public.gtc_manual_checks%rowtype;
begin
  select * into j
  from public.gtc_auto_jobs
  where request_id=p_id
  for update;
  if not found then
    return jsonb_build_object('status','missing_job');
  end if;

  if p_lease is null then
    if j.state <> 'manual' or j.last_error <> 'empty_result' then
      return jsonb_build_object('status','not_empty_result_fallback');
    end if;
  elsif j.state <> 'running' or j.lease_token is distinct from p_lease
     or j.lease_until is null or j.lease_until <= now() then
    return jsonb_build_object('status','stale');
  end if;

  select * into c
  from public.gtc_manual_checks
  where id=p_id
  for update;
  if not found then
    return jsonb_build_object('status','missing_request');
  end if;

  if c.status = 'completed' then
    update public.gtc_auto_jobs
      set state='done', lease_token=null, lease_until=null, last_error=null
      where request_id=p_id;
    if c.delivery_status <> 'sent' then
      insert into public.gtc_check_deliveries(request_id)
      values(p_id) on conflict do nothing;
    end if;
    return jsonb_build_object('status','already_completed');
  end if;
  if c.status <> 'pending' then
    return jsonb_build_object('status','not_pending');
  end if;

  update public.gtc_manual_checks
  set status='completed',
      result_text='GetContact tidak mengembalikan tag untuk nomor ini.',
      charged_idr=0,
      used_free_check=false,
      delivery_status='pending',
      completed_at=now()
  where id=p_id and status='pending';

  update public.gtc_auto_jobs
  set state='done', lease_token=null, lease_until=null, last_error=null
  where request_id=p_id;

  insert into public.gtc_check_deliveries(request_id)
  values(p_id) on conflict do nothing;

  return jsonb_build_object('status','completed','charged_idr',0,'used_free_check',false);
end;
$$;

revoke all on function public.gtc_complete_empty_auto_check_no_charge(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.gtc_complete_empty_auto_check_no_charge(uuid,uuid)
  to service_role;

notify pgrst, 'reload schema';
commit;
