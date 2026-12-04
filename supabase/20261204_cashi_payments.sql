-- Migrasi Payment Gateway Cashi.id (QRIS 20 menit + webhook HMAC + polling cadangan).
-- 1) Tabel public.gtc_cashi_payments + indeks polling & 1 QRIS aktif per user.
-- 2) Fungsi atomik public.gtc_credit_cashi_payment (idempotent anti double-credit via unique reference_id).
-- 3) Perbarui public.gtc_admin_business_summary (/omzet) agar menjumlahkan top up Sibagi + Cashi.id.
-- Jalankan SATU KALI di Supabase SQL Editor sebelum deploy kode terbaru.

begin;

create table if not exists public.gtc_cashi_payments (
  order_id text primary key,
  payment_id text,
  telegram_id bigint not null references public.gtc_users(telegram_id),
  amount_idr bigint not null check (amount_idr >= 2000 and amount_idr <= 10000000),
  request_amount bigint not null check (request_amount >= amount_idr),
  total_amount bigint not null check (total_amount >= amount_idr),
  fee_idr bigint not null default 0 check (fee_idr >= 0),
  status text not null default 'pending'
    check (status in ('pending', 'credited', 'expired', 'cancelled')),
  qr_message_id bigint,
  expires_at timestamptz not null,
  poll_count integer not null default 0,
  last_polled_at timestamptz,
  last_provider_status text,
  last_error text,
  credit_source text,
  credited_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.gtc_cashi_payments enable row level security;

create index if not exists idx_gtc_cashi_payments_pending_poll
  on public.gtc_cashi_payments (last_polled_at asc nulls first, created_at asc)
  where status = 'pending';

create index if not exists idx_gtc_cashi_payments_user_pending
  on public.gtc_cashi_payments (telegram_id, created_at desc)
  where status = 'pending';

create index if not exists idx_gtc_cashi_payments_created_desc
  on public.gtc_cashi_payments (created_at desc);

create or replace function public.gtc_credit_cashi_payment(
  p_order_id text,
  p_verified_amount bigint,
  p_credit_source text default 'webhook'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_pay public.gtc_cashi_payments%rowtype;
  v_balance bigint;
  v_reference text;
  v_tx_id bigint;
  v_source text := coalesce(nullif(btrim(p_credit_source), ''), 'webhook');
begin
  if p_order_id is null or btrim(p_order_id) = '' then
    return jsonb_build_object('status', 'invalid_order');
  end if;

  select * into v_pay
  from public.gtc_cashi_payments
  where order_id = p_order_id
  for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_pay.status = 'credited' then
    select balance_idr into v_balance
    from public.gtc_wallets
    where telegram_id = v_pay.telegram_id;
    return jsonb_build_object(
      'status', 'already_credited',
      'order_id', v_pay.order_id,
      'telegram_id', v_pay.telegram_id,
      'amount_idr', v_pay.amount_idr,
      'total_amount', v_pay.total_amount,
      'balance_idr', v_balance
    );
  end if;

  if p_verified_amount is not null and p_verified_amount > 0 then
    if p_verified_amount <> v_pay.total_amount
       and p_verified_amount <> v_pay.request_amount
       and p_verified_amount <> v_pay.amount_idr then
      return jsonb_build_object(
        'status', 'amount_mismatch',
        'expected_total', v_pay.total_amount,
        'received_amount', p_verified_amount
      );
    end if;
  end if;

  perform 1 from public.gtc_wallets
  where telegram_id = v_pay.telegram_id
  for update;
  if not found then
    return jsonb_build_object('status', 'wallet_missing');
  end if;

  v_reference := 'cashi:' || v_pay.order_id;
  insert into public.gtc_wallet_transactions (telegram_id, kind, amount_idr, free_checks_delta, reference_id)
  values (v_pay.telegram_id, 'topup', v_pay.amount_idr, 0, v_reference)
  on conflict do nothing
  returning id into v_tx_id;

  if v_tx_id is null then
    update public.gtc_cashi_payments
    set status = 'credited',
        credited_at = coalesce(credited_at, now()),
        credit_source = coalesce(credit_source, v_source),
        last_provider_status = 'SETTLED',
        last_error = null
    where order_id = v_pay.order_id;

    select balance_idr into v_balance
    from public.gtc_wallets
    where telegram_id = v_pay.telegram_id;

    return jsonb_build_object(
      'status', 'already_credited',
      'order_id', v_pay.order_id,
      'telegram_id', v_pay.telegram_id,
      'amount_idr', v_pay.amount_idr,
      'total_amount', v_pay.total_amount,
      'balance_idr', v_balance
    );
  end if;

  update public.gtc_wallets
  set balance_idr = balance_idr + v_pay.amount_idr,
      updated_at = now()
  where telegram_id = v_pay.telegram_id
  returning balance_idr into v_balance;

  update public.gtc_cashi_payments
  set status = 'credited',
      credited_at = now(),
      credit_source = v_source,
      last_provider_status = 'SETTLED',
      last_error = null
  where order_id = v_pay.order_id;

  return jsonb_build_object(
    'status', 'credited',
    'order_id', v_pay.order_id,
    'telegram_id', v_pay.telegram_id,
    'amount_idr', v_pay.amount_idr,
    'total_amount', v_pay.total_amount,
    'balance_idr', v_balance
  );
end;
$function$;

revoke all on function public.gtc_credit_cashi_payment(text, bigint, text) from public, anon, authenticated;
grant execute on function public.gtc_credit_cashi_payment(text, bigint, text) to service_role;

-- Perbarui ringkasan /omzet agar menghitung gabungan top up Sibagi + Cashi.id
create or replace function public.gtc_admin_business_summary()
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_today_start timestamptz;
  v_month_start timestamptz;
  v_today_label text;
  v_month_label text;

  v_today_topup_count bigint := 0;
  v_today_topup_idr bigint := 0;
  v_month_topup_count bigint := 0;
  v_month_topup_idr bigint := 0;
  v_total_topup_count bigint := 0;
  v_total_topup_idr bigint := 0;

  v_today_checks_total bigint := 0;
  v_today_checks_standard bigint := 0;
  v_today_checks_instant bigint := 0;
  v_today_checks_revenue_idr bigint := 0;

  v_month_checks_total bigint := 0;
  v_month_checks_standard bigint := 0;
  v_month_checks_instant bigint := 0;
  v_month_checks_revenue_idr bigint := 0;

  v_today_new_users bigint := 0;
  v_month_new_users bigint := 0;
  v_total_users bigint := 0;
  v_active_users bigint := 0;
  v_blocked_users bigint := 0;

  v_total_wallet_balance_idr bigint := 0;
  v_total_free_checks bigint := 0;
  v_pending_checks_count bigint := 0;
begin
  v_today_start := date_trunc('day', now() at time zone 'Asia/Jakarta') at time zone 'Asia/Jakarta';
  v_month_start := date_trunc('month', now() at time zone 'Asia/Jakarta') at time zone 'Asia/Jakarta';
  v_today_label := to_char(now() at time zone 'Asia/Jakarta', 'DD/MM/YYYY');
  v_month_label := to_char(now() at time zone 'Asia/Jakarta', 'YYYY-MM');

  -- Gabungan top up berhasil (Sibagi + Cashi.id)
  with all_topups as (
    select amount_idr, coalesce(credited_at, created_at) as paid_at
    from public.gtc_sibagi_payments
    where status = 'credited'
    union all
    select amount_idr, coalesce(credited_at, created_at) as paid_at
    from public.gtc_cashi_payments
    where status = 'credited'
  )
  select
    count(*) filter (where paid_at >= v_today_start),
    coalesce(sum(amount_idr) filter (where paid_at >= v_today_start), 0),
    count(*) filter (where paid_at >= v_month_start),
    coalesce(sum(amount_idr) filter (where paid_at >= v_month_start), 0),
    count(*),
    coalesce(sum(amount_idr), 0)
  into
    v_today_topup_count, v_today_topup_idr,
    v_month_topup_count, v_month_topup_idr,
    v_total_topup_count, v_total_topup_idr
  from all_topups;

  select
    count(*) filter (where coalesce(c.completed_at, c.created_at) >= v_today_start),
    count(*) filter (where coalesce(c.completed_at, c.created_at) >= v_today_start and coalesce(j.mode, 'standard') <> 'instant'),
    count(*) filter (where coalesce(c.completed_at, c.created_at) >= v_today_start and j.mode = 'instant'),
    coalesce(sum(c.charged_idr) filter (where coalesce(c.completed_at, c.created_at) >= v_today_start), 0),
    count(*) filter (where coalesce(c.completed_at, c.created_at) >= v_month_start),
    count(*) filter (where coalesce(c.completed_at, c.created_at) >= v_month_start and coalesce(j.mode, 'standard') <> 'instant'),
    count(*) filter (where coalesce(c.completed_at, c.created_at) >= v_month_start and j.mode = 'instant'),
    coalesce(sum(c.charged_idr) filter (where coalesce(c.completed_at, c.created_at) >= v_month_start), 0)
  into
    v_today_checks_total, v_today_checks_standard, v_today_checks_instant, v_today_checks_revenue_idr,
    v_month_checks_total, v_month_checks_standard, v_month_checks_instant, v_month_checks_revenue_idr
  from public.gtc_manual_checks c
  left join public.gtc_auto_jobs j on j.request_id = c.id
  where c.status = 'completed';

  select
    count(*) filter (where created_at >= v_today_start),
    count(*) filter (where created_at >= v_month_start),
    count(*),
    count(*) filter (where bot_blocked_at is null),
    count(*) filter (where bot_blocked_at is not null)
  into
    v_today_new_users, v_month_new_users, v_total_users, v_active_users, v_blocked_users
  from public.gtc_users;

  select
    coalesce(sum(balance_idr), 0),
    coalesce(sum(free_checks), 0)
  into v_total_wallet_balance_idr, v_total_free_checks
  from public.gtc_wallets;

  select count(*)
  into v_pending_checks_count
  from public.gtc_manual_checks
  where status = 'pending';

  return jsonb_build_object(
    'today_label', v_today_label,
    'month_label', v_month_label,
    'today_topup_count', v_today_topup_count,
    'today_topup_idr', v_today_topup_idr,
    'month_topup_count', v_month_topup_count,
    'month_topup_idr', v_month_topup_idr,
    'total_topup_count', v_total_topup_count,
    'total_topup_idr', v_total_topup_idr,
    'today_checks_total', v_today_checks_total,
    'today_checks_standard', v_today_checks_standard,
    'today_checks_instant', v_today_checks_instant,
    'today_checks_revenue_idr', v_today_checks_revenue_idr,
    'month_checks_total', v_month_checks_total,
    'month_checks_standard', v_month_checks_standard,
    'month_checks_instant', v_month_checks_instant,
    'month_checks_revenue_idr', v_month_checks_revenue_idr,
    'today_new_users', v_today_new_users,
    'month_new_users', v_month_new_users,
    'total_users', v_total_users,
    'active_users', v_active_users,
    'blocked_users', v_blocked_users,
    'total_wallet_balance_idr', v_total_wallet_balance_idr,
    'total_free_checks', v_total_free_checks,
    'pending_checks_count', v_pending_checks_count
  );
end;
$function$;

revoke all on function public.gtc_admin_business_summary() from public, anon, authenticated;
grant execute on function public.gtc_admin_business_summary() to service_role;

commit;
