-- Apply after 20261119_mode_based_check_pricing.sql.
-- Award one free check to the inviter after the referred user completes
-- their first successful check. The unique wallet transaction reference
-- makes the credit idempotent.
begin;

alter table public.gtc_referrals
  add column if not exists rewarded_at timestamptz;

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
  v_referrer bigint;
  v_reward_tx_id bigint;
  v_referral_bonus boolean := false;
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

  -- A referred account can grant its inviter only once, regardless of how
  -- many successful checks that account completes later.
  select r.referrer_telegram_id into v_referrer
  from public.gtc_referrals r
  where r.referred_telegram_id=v_check.telegram_id
    and r.referrer_telegram_id<>v_check.telegram_id
    and r.rewarded_at is null
    and not exists (
      select 1 from public.gtc_manual_checks prior
      where prior.telegram_id=v_check.telegram_id
        and prior.id<>p_id
        and prior.status='completed'
    )
  for update;
  if found then
    perform 1 from public.gtc_wallets where telegram_id=v_referrer for update;
    if found then
      insert into public.gtc_wallet_transactions(telegram_id,kind,amount_idr,free_checks_delta,reference_id)
      values(v_referrer,'referral_bonus',0,1,'referral_first_check:'||v_check.telegram_id::text)
      on conflict do nothing
      returning id into v_reward_tx_id;

      if v_reward_tx_id is not null then
        update public.gtc_wallets
        set free_checks=free_checks+1,updated_at=now()
        where telegram_id=v_referrer;
        v_referral_bonus := true;
      end if;

      update public.gtc_referrals
      set rewarded_at=coalesce(rewarded_at,now())
      where referred_telegram_id=v_check.telegram_id;
    end if;
  end if;

  return jsonb_build_object(
    'status','completed',
    'referral_bonus',v_referral_bonus,
    'referrer_telegram_id',case when v_referral_bonus then v_referrer else null end
  );
end;
$function$;

revoke all on function public.gtc_finish_manual_check(uuid,text) from public,anon,authenticated;
grant execute on function public.gtc_finish_manual_check(uuid,text) to service_role;

commit;
