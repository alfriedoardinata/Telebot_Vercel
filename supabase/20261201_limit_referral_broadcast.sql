-- Migrasi gabungan:
-- 1) Batas cek dinamis per siklus (reset manual / ubah batas dari Telegram) + auto-maintenance.
-- 2) Bonus referral dipindah dari cek pertama ke top up pertama (minimal Rp1.000, +1 kuota gratis).
-- 3) Kunci atomik batch broadcast agar tidak pernah kirim dobel saat klik ganda atau cron bersamaan.
-- Jalankan SATU KALI di Supabase SQL Editor sebelum deploy kode terbaru.

begin;

-- =========================================================
-- 1. BATAS CEK DINAMIS PER SIKLUS + AUTO-MAINTENANCE
-- =========================================================

create table if not exists public.gtc_check_limit_state (
  id integer primary key check (id = 1),
  cycle_id integer not null default 1 check (cycle_id >= 1),
  limit_count integer not null default 35 check (limit_count >= 1 and limit_count <= 100000),
  used_count integer not null default 0 check (used_count >= 0),
  last_notified_limit integer,
  alert_state text not null default 'idle'
    check (alert_state in ('idle', 'pending', 'sending', 'sent', 'manual')),
  alert_attempts integer not null default 0 check (alert_attempts >= 0),
  alert_lease uuid,
  alert_leased_until timestamptz,
  alert_sent_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.gtc_check_limit_events (
  request_id uuid primary key,
  cycle_id integer not null,
  counted_at timestamptz not null default now()
);

alter table public.gtc_check_limit_state enable row level security;
alter table public.gtc_check_limit_events enable row level security;

insert into public.gtc_check_limit_state (id, cycle_id, limit_count, used_count)
values (1, 1, 35, 0)
on conflict (id) do nothing;

create or replace function public.gtc_register_check_limit_usage(p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_state public.gtc_check_limit_state%rowtype;
  v_inserted_id uuid;
  v_threshold_reached boolean := false;
  v_auto_maintenance boolean := false;
  v_maint jsonb;
  v_maint_message text;
  v_default_message constant text :=
    '⚠️ Bot sedang maintenance untuk pembaruan layanan.' || E'\n' ||
    'Permintaan cek sementara ditutup dan saldo tidak dipotong.' || E'\n' ||
    'Silakan coba lagi setelah maintenance selesai.';
begin
  insert into public.gtc_check_limit_state (id, cycle_id, limit_count, used_count)
  values (1, 1, 35, 0)
  on conflict (id) do nothing;

  select * into v_state
  from public.gtc_check_limit_state
  where id = 1
  for update;

  insert into public.gtc_check_limit_events (request_id, cycle_id)
  values (p_request_id, v_state.cycle_id)
  on conflict do nothing
  returning request_id into v_inserted_id;

  if v_inserted_id is not null then
    update public.gtc_check_limit_state
    set used_count = used_count + 1,
        updated_at = now()
    where id = 1
    returning * into v_state;
  end if;

  if v_state.used_count >= v_state.limit_count
     and (v_state.last_notified_limit is null or v_state.last_notified_limit < v_state.limit_count) then
    v_threshold_reached := true;

    update public.gtc_check_limit_state
    set last_notified_limit = v_state.limit_count,
        alert_state = 'pending',
        alert_attempts = 0,
        alert_lease = null,
        alert_leased_until = null,
        updated_at = now()
    where id = 1
    returning * into v_state;

    -- Aktifkan maintenance otomatis kecuali admin sudah menyalakan maintenance manual.
    select setting_value into v_maint
    from public.gtc_bot_settings
    where setting_key = 'bot_maintenance'
    for update;

    if coalesce((v_maint->>'enabled')::boolean, false) = false
       or coalesce(v_maint->>'source', '') = 'check_limit' then
      v_maint_message := coalesce(nullif(btrim(v_maint->>'message'), ''), v_default_message);
      insert into public.gtc_bot_settings (setting_key, setting_value, updated_at)
      values (
        'bot_maintenance',
        jsonb_build_object(
          'enabled', true,
          'message', v_maint_message,
          'source', 'check_limit',
          'cycle_id', v_state.cycle_id,
          'limit_count', v_state.limit_count,
          'used_count', v_state.used_count
        ),
        now()
      )
      on conflict (setting_key) do update
      set setting_value = excluded.setting_value,
          updated_at = excluded.updated_at;
      v_auto_maintenance := true;
    end if;
  end if;

  return jsonb_build_object(
    'counted', v_inserted_id is not null,
    'cycle_id', v_state.cycle_id,
    'used_count', v_state.used_count,
    'limit_count', v_state.limit_count,
    'threshold_reached', v_threshold_reached,
    'auto_maintenance_enabled', v_auto_maintenance
  );
end;
$function$;

create or replace function public.gtc_claim_check_limit_alert()
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_state public.gtc_check_limit_state%rowtype;
  v_lease uuid := gen_random_uuid();
begin
  select * into v_state
  from public.gtc_check_limit_state
  where id = 1
  for update;

  if not found then return null; end if;

  if v_state.alert_state = 'sending' and v_state.alert_leased_until > now() then
    return null;
  end if;

  if v_state.alert_state not in ('pending', 'sending') then
    return null;
  end if;

  if v_state.alert_attempts >= 5 then
    update public.gtc_check_limit_state
    set alert_state = 'manual',
        alert_lease = null,
        alert_leased_until = null,
        updated_at = now()
    where id = 1;
    return null;
  end if;

  update public.gtc_check_limit_state
  set alert_state = 'sending',
      alert_attempts = alert_attempts + 1,
      alert_lease = v_lease,
      alert_leased_until = now() + interval '60 seconds',
      updated_at = now()
  where id = 1
  returning * into v_state;

  return jsonb_build_object(
    'cycle_id', v_state.cycle_id,
    'used_count', v_state.used_count,
    'limit_count', v_state.limit_count,
    'lease', v_lease::text
  );
end;
$function$;

create or replace function public.gtc_ack_check_limit_alert(p_lease uuid, p_sent boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_state public.gtc_check_limit_state%rowtype;
begin
  select * into v_state
  from public.gtc_check_limit_state
  where id = 1 and alert_lease = p_lease
  for update;

  if not found then return false; end if;

  if p_sent then
    update public.gtc_check_limit_state
    set alert_state = 'sent',
        alert_sent_at = now(),
        alert_lease = null,
        alert_leased_until = null,
        updated_at = now()
    where id = 1;
  else
    update public.gtc_check_limit_state
    set alert_state = case when alert_attempts >= 5 then 'manual' else 'pending' end,
        alert_lease = null,
        alert_leased_until = null,
        updated_at = now()
    where id = 1;
  end if;

  return true;
end;
$function$;

create or replace function public.gtc_set_check_limit(p_limit integer, p_admin_id bigint default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_state public.gtc_check_limit_state%rowtype;
  v_maint jsonb;
  v_maint_enabled boolean := false;
  v_maint_source text := '';
  v_auto_disabled boolean := false;
  v_maint_message text;
begin
  if p_limit is null or p_limit < 1 or p_limit > 100000 then
    raise exception 'Batas cek harus antara 1 sampai 100000';
  end if;

  insert into public.gtc_check_limit_state (id, cycle_id, limit_count, used_count)
  values (1, 1, p_limit, 0)
  on conflict (id) do nothing;

  select * into v_state
  from public.gtc_check_limit_state
  where id = 1
  for update;

  if v_state.used_count < p_limit then
    update public.gtc_check_limit_state
    set limit_count = p_limit,
        last_notified_limit = null,
        alert_state = 'idle',
        alert_attempts = 0,
        alert_lease = null,
        alert_leased_until = null,
        updated_at = now()
    where id = 1
    returning * into v_state;
  else
    update public.gtc_check_limit_state
    set limit_count = p_limit,
        updated_at = now()
    where id = 1
    returning * into v_state;
  end if;

  select setting_value into v_maint
  from public.gtc_bot_settings
  where setting_key = 'bot_maintenance'
  for update;

  v_maint_enabled := coalesce((v_maint->>'enabled')::boolean, false);
  v_maint_source := coalesce(v_maint->>'source', '');

  -- Otomatis matikan maintenance jika sebelumnya aktif karena batas cek dan sekarang masih ada sisa.
  if v_state.used_count < v_state.limit_count and v_maint_enabled and v_maint_source = 'check_limit' then
    v_maint_message := coalesce(nullif(btrim(v_maint->>'message'), ''), '⚠️ Bot sedang maintenance.');
    update public.gtc_bot_settings
    set setting_value = jsonb_build_object(
          'enabled', false,
          'message', v_maint_message,
          'source', 'check_limit_auto_off',
          'updated_by', p_admin_id
        ),
        updated_at = now()
    where setting_key = 'bot_maintenance';
    v_maint_enabled := false;
    v_maint_source := 'check_limit_auto_off';
    v_auto_disabled := true;
  end if;

  return jsonb_build_object(
    'cycle_id', v_state.cycle_id,
    'used_count', v_state.used_count,
    'limit_count', v_state.limit_count,
    'remaining', greatest(0, v_state.limit_count - v_state.used_count),
    'maintenance_auto_disabled', v_auto_disabled,
    'maintenance_enabled', v_maint_enabled,
    'maintenance_source', v_maint_source
  );
end;
$function$;

create or replace function public.gtc_reset_check_limit_cycle(p_start_count integer default 0, p_admin_id bigint default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_state public.gtc_check_limit_state%rowtype;
  v_maint jsonb;
  v_maint_enabled boolean := false;
  v_maint_source text := '';
  v_auto_disabled boolean := false;
  v_maint_message text;
begin
  if p_start_count is null or p_start_count < 0 or p_start_count > 100000 then
    raise exception 'Angka awal harus antara 0 sampai 100000';
  end if;

  insert into public.gtc_check_limit_state (id, cycle_id, limit_count, used_count)
  values (1, 1, 35, 0)
  on conflict (id) do nothing;

  select * into v_state
  from public.gtc_check_limit_state
  where id = 1
  for update;

  update public.gtc_check_limit_state
  set cycle_id = cycle_id + 1,
      used_count = p_start_count,
      last_notified_limit = null,
      alert_state = 'idle',
      alert_attempts = 0,
      alert_lease = null,
      alert_leased_until = null,
      updated_at = now()
  where id = 1
  returning * into v_state;

  select setting_value into v_maint
  from public.gtc_bot_settings
  where setting_key = 'bot_maintenance'
  for update;

  v_maint_enabled := coalesce((v_maint->>'enabled')::boolean, false);
  v_maint_source := coalesce(v_maint->>'source', '');

  if v_state.used_count < v_state.limit_count and v_maint_enabled and v_maint_source = 'check_limit' then
    v_maint_message := coalesce(nullif(btrim(v_maint->>'message'), ''), '⚠️ Bot sedang maintenance.');
    update public.gtc_bot_settings
    set setting_value = jsonb_build_object(
          'enabled', false,
          'message', v_maint_message,
          'source', 'check_limit_auto_off',
          'updated_by', p_admin_id
        ),
        updated_at = now()
    where setting_key = 'bot_maintenance';
    v_maint_enabled := false;
    v_maint_source := 'check_limit_auto_off';
    v_auto_disabled := true;
  end if;

  return jsonb_build_object(
    'cycle_id', v_state.cycle_id,
    'used_count', v_state.used_count,
    'limit_count', v_state.limit_count,
    'remaining', greatest(0, v_state.limit_count - v_state.used_count),
    'maintenance_auto_disabled', v_auto_disabled,
    'maintenance_enabled', v_maint_enabled,
    'maintenance_source', v_maint_source
  );
end;
$function$;

create or replace function public.gtc_get_check_limit_status()
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_state public.gtc_check_limit_state%rowtype;
  v_maint jsonb;
begin
  select * into v_state
  from public.gtc_check_limit_state
  where id = 1;

  select setting_value into v_maint
  from public.gtc_bot_settings
  where setting_key = 'bot_maintenance';

  return jsonb_build_object(
    'cycle_id', coalesce(v_state.cycle_id, 1),
    'used_count', coalesce(v_state.used_count, 0),
    'limit_count', coalesce(v_state.limit_count, 35),
    'remaining', greatest(0, coalesce(v_state.limit_count, 35) - coalesce(v_state.used_count, 0)),
    'alert_state', coalesce(v_state.alert_state, 'idle'),
    'maintenance_enabled', coalesce((v_maint->>'enabled')::boolean, false),
    'maintenance_source', coalesce(v_maint->>'source', '')
  );
end;
$function$;

revoke all on function public.gtc_register_check_limit_usage(uuid) from public, anon, authenticated;
grant execute on function public.gtc_register_check_limit_usage(uuid) to service_role;

revoke all on function public.gtc_claim_check_limit_alert() from public, anon, authenticated;
grant execute on function public.gtc_claim_check_limit_alert() to service_role;

revoke all on function public.gtc_ack_check_limit_alert(uuid, boolean) from public, anon, authenticated;
grant execute on function public.gtc_ack_check_limit_alert(uuid, boolean) to service_role;

revoke all on function public.gtc_set_check_limit(integer, bigint) from public, anon, authenticated;
grant execute on function public.gtc_set_check_limit(integer, bigint) to service_role;

revoke all on function public.gtc_reset_check_limit_cycle(integer, bigint) from public, anon, authenticated;
grant execute on function public.gtc_reset_check_limit_cycle(integer, bigint) to service_role;

revoke all on function public.gtc_get_check_limit_status() from public, anon, authenticated;
grant execute on function public.gtc_get_check_limit_status() to service_role;

-- =========================================================
-- 2. REFERRAL BONUS DIPINDAH KE TOP UP PERTAMA (>= Rp1.000)
-- =========================================================

-- Hapus trigger bonus referral dari penyelesaian cek pertama.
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

  return jsonb_build_object(
    'status','completed',
    'referral_bonus',false,
    'referrer_telegram_id',null
  );
end;
$function$;

revoke all on function public.gtc_finish_manual_check(uuid, text) from public, anon, authenticated;
grant execute on function public.gtc_finish_manual_check(uuid, text) to service_role;

-- Fungsi atomik baru: beri 1 kuota cek gratis ke pengundang saat top up pertama (>= Rp1.000).
create or replace function public.gtc_grant_referral_first_topup(
  p_telegram_id bigint,
  p_amount_idr bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_referrer bigint;
  v_reward_tx_id bigint;
begin
  if p_telegram_id is null or p_amount_idr is null or p_amount_idr < 1000 then
    return jsonb_build_object('rewarded', false, 'reason', 'below_minimum');
  end if;

  select r.referrer_telegram_id into v_referrer
  from public.gtc_referrals r
  where r.referred_telegram_id = p_telegram_id
    and r.referrer_telegram_id <> p_telegram_id
    and r.rewarded_at is null
  for update;

  if not found then
    return jsonb_build_object('rewarded', false, 'reason', 'not_eligible');
  end if;

  -- Pastikan belum pernah menerima bonus referral versi lama maupun baru untuk user ini.
  if exists (
    select 1 from public.gtc_wallet_transactions
    where reference_id in (
      'referral_first_topup:' || p_telegram_id::text,
      'referral_first_check:' || p_telegram_id::text
    )
  ) then
    update public.gtc_referrals
    set rewarded_at = coalesce(rewarded_at, now())
    where referred_telegram_id = p_telegram_id;
    return jsonb_build_object('rewarded', false, 'reason', 'already_rewarded');
  end if;

  perform 1 from public.gtc_wallets where telegram_id = v_referrer for update;
  if not found then
    return jsonb_build_object('rewarded', false, 'reason', 'referrer_wallet_missing');
  end if;

  insert into public.gtc_wallet_transactions (telegram_id, kind, amount_idr, free_checks_delta, reference_id)
  values (v_referrer, 'referral_bonus', 0, 1, 'referral_first_topup:' || p_telegram_id::text)
  on conflict do nothing
  returning id into v_reward_tx_id;

  update public.gtc_referrals
  set rewarded_at = coalesce(rewarded_at, now())
  where referred_telegram_id = p_telegram_id;

  if v_reward_tx_id is null then
    return jsonb_build_object('rewarded', false, 'reason', 'already_rewarded');
  end if;

  update public.gtc_wallets
  set free_checks = free_checks + 1,
      updated_at = now()
  where telegram_id = v_referrer;

  return jsonb_build_object(
    'rewarded', true,
    'referrer_telegram_id', v_referrer
  );
end;
$function$;

revoke all on function public.gtc_grant_referral_first_topup(bigint, bigint) from public, anon, authenticated;
grant execute on function public.gtc_grant_referral_first_topup(bigint, bigint) to service_role;

-- =========================================================
-- 3. KUNCI ATOMIK BATCH BROADCAST (ANTI DOBEL KIRIM)
-- =========================================================

create or replace function public.gtc_claim_broadcast_batch(
  p_campaign_id text default null,
  p_allowed_phases text[] default array['sending'],
  p_stale_seconds integer default 90
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_row public.gtc_bot_settings%rowtype;
  v_campaign jsonb;
  v_phase text;
  v_cid text;
  v_stale boolean := false;
  v_lease text := gen_random_uuid()::text;
  v_updated jsonb;
begin
  select * into v_row
  from public.gtc_bot_settings
  where setting_key = 'bot_broadcast'
  for update;

  if not found then
    return jsonb_build_object('claimed', false, 'reason', 'missing');
  end if;

  v_campaign := coalesce(v_row.setting_value, '{}'::jsonb);
  v_phase := coalesce(v_campaign->>'phase', 'idle');
  v_cid := coalesce(v_campaign->>'campaignId', '');

  if v_cid = '' or v_phase = 'idle' then
    return jsonb_build_object('claimed', false, 'reason', 'idle');
  end if;

  if p_campaign_id is not null and v_cid <> p_campaign_id then
    return jsonb_build_object('claimed', false, 'reason', 'mismatch');
  end if;

  v_stale := (v_phase = 'processing') and (v_row.updated_at < now() - make_interval(secs => greatest(30, p_stale_seconds)));

  if v_phase = 'processing' and not v_stale then
    return jsonb_build_object('claimed', false, 'reason', 'busy');
  end if;

  if not (v_phase = any(p_allowed_phases)) and not (v_stale and ('processing' = any(p_allowed_phases))) then
    return jsonb_build_object('claimed', false, 'reason', 'phase_not_allowed', 'phase', v_phase);
  end if;

  v_updated := v_campaign || jsonb_build_object(
    'phase', 'processing',
    'lease', v_lease
  );

  update public.gtc_bot_settings
  set setting_value = v_updated,
      updated_at = now()
  where setting_key = 'bot_broadcast';

  return jsonb_build_object(
    'claimed', true,
    'lease', v_lease,
    'campaign', v_updated
  );
end;
$function$;

revoke all on function public.gtc_claim_broadcast_batch(text, text[], integer) from public, anon, authenticated;
grant execute on function public.gtc_claim_broadcast_batch(text, text[], integer) to service_role;

commit;
