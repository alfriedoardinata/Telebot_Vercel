-- Apply after 20261118_dual_check_modes.sql.
-- Prices checks according to the job's effective queue mode. If an instant
-- job is moved to the standard queue by fallback, it is charged at the
-- standard rate. Existing free-check-first behavior is preserved.
begin;

create or replace function public.gtc_finish_manual_check(p_id uuid, p_result text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_check public.gtc_manual_checks%rowtype;
  v_free integer;
  v_balance bigint;
  v_price bigint;
  v_mode text;
begin
  if p_result is null or length(btrim(p_result)) < 1 or length(p_result) > 2500 then
    return jsonb_build_object('status','invalid_result');
  end if;

  select * into v_check
  from public.gtc_manual_checks
  where id=p_id
  for update;
  if not found then return jsonb_build_object('status','not_found'); end if;
  if v_check.status='completed' then return jsonb_build_object('status','already_completed'); end if;
  if v_check.status<>'pending' then return jsonb_build_object('status','not_pending'); end if;

  select a.mode into v_mode
  from public.gtc_auto_jobs a
  where a.request_id=p_id;
  v_price := case when v_mode='instant' then 1500 else 1000 end;

  select free_checks,balance_idr into v_free,v_balance
  from public.gtc_wallets
  where telegram_id=v_check.telegram_id
  for update;
  if not found then return jsonb_build_object('status','wallet_missing'); end if;

  if v_free>0 then
    update public.gtc_wallets
    set free_checks=free_checks-1,updated_at=now()
    where telegram_id=v_check.telegram_id;
    update public.gtc_manual_checks
    set status='completed',result_text=p_result,used_free_check=true,charged_idr=0,completed_at=now()
    where id=p_id;
    insert into public.gtc_wallet_transactions(telegram_id,kind,amount_idr,free_checks_delta,reference_id)
    values(v_check.telegram_id,'check',0,-1,'manual_check:'||p_id::text);
  else
    if v_balance<v_price then return jsonb_build_object('status','insufficient'); end if;
    update public.gtc_wallets
    set balance_idr=balance_idr-v_price,updated_at=now()
    where telegram_id=v_check.telegram_id;
    update public.gtc_manual_checks
    set status='completed',result_text=p_result,used_free_check=false,charged_idr=v_price,completed_at=now()
    where id=p_id;
    insert into public.gtc_wallet_transactions(telegram_id,kind,amount_idr,free_checks_delta,reference_id)
    values(v_check.telegram_id,'check',-v_price,0,'manual_check:'||p_id::text);
  end if;
  return jsonb_build_object('status','completed');
end;
$function$;

commit;
