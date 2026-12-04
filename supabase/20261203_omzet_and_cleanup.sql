-- Migrasi dashboard /omzet & pembersihan antrean cek lama yang nyangkut.
-- Jalankan SATU KALI di Supabase SQL Editor sebelum deploy kode terbaru.

begin;

-- 1. Laporan ringkas bisnis (hari ini & bulan ini dalam WIB / Asia/Jakarta)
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

  -- Top up Sibagi berhasil (credited)
  select
    count(*) filter (where coalesce(credited_at, created_at) >= v_today_start),
    coalesce(sum(amount_idr) filter (where coalesce(credited_at, created_at) >= v_today_start), 0),
    count(*) filter (where coalesce(credited_at, created_at) >= v_month_start),
    coalesce(sum(amount_idr) filter (where coalesce(credited_at, created_at) >= v_month_start), 0),
    count(*),
    coalesce(sum(amount_idr), 0)
  into
    v_today_topup_count, v_today_topup_idr,
    v_month_topup_count, v_month_topup_idr,
    v_total_topup_count, v_total_topup_idr
  from public.gtc_sibagi_payments
  where status = 'credited';

  -- Cek nomor selesai (standar vs instan)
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

  -- Pengguna
  select
    count(*) filter (where created_at >= v_today_start),
    count(*) filter (where created_at >= v_month_start),
    count(*),
    count(*) filter (where bot_blocked_at is null),
    count(*) filter (where bot_blocked_at is not null)
  into
    v_today_new_users, v_month_new_users, v_total_users, v_active_users, v_blocked_users
  from public.gtc_users;

  -- Total saldo & kuota gratis pengguna
  select
    coalesce(sum(balance_idr), 0),
    coalesce(sum(free_checks), 0)
  into v_total_wallet_balance_idr, v_total_free_checks
  from public.gtc_wallets;

  -- Antrean cek yang masih pending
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

-- 2. Pembersihan aman untuk antrean cek lama yang nyangkut di status pending/manual
create or replace function public.gtc_cleanup_stale_pending_checks(
  p_older_than_minutes integer default 30
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_mins integer := greatest(1, least(coalesce(p_older_than_minutes, 30), 43200));
  v_items jsonb := '[]'::jsonb;
  v_count integer := 0;
begin
  with targets as (
    select c.id, c.telegram_id, c.phone_e164
    from public.gtc_manual_checks c
    left join public.gtc_auto_jobs j on j.request_id = c.id
    where c.status = 'pending'
      and c.created_at < now() - make_interval(mins => v_mins)
      and (j.state is null or j.state = 'manual')
    for update of c skip locked
  ),
  updated as (
    update public.gtc_manual_checks c
    set status = 'cancelled'
    from targets t
    where c.id = t.id
      and c.status = 'pending'
    returning c.id, c.telegram_id, c.phone_e164
  )
  select
    count(*),
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', id::text,
          'telegram_id', telegram_id,
          'phone_e164', phone_e164
        )
      ),
      '[]'::jsonb
    )
  into v_count, v_items
  from updated;

  return jsonb_build_object(
    'cancelled_count', v_count,
    'older_than_minutes', v_mins,
    'items', v_items
  );
end;
$function$;

revoke all on function public.gtc_cleanup_stale_pending_checks(integer) from public, anon, authenticated;
grant execute on function public.gtc_cleanup_stale_pending_checks(integer) to service_role;

commit;
