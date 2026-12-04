-- Migrasi top up otomatis Sibagi:
-- 1) Menambah kolom audit polling, pesan QRIS, batas waktu 15 menit, dan deteksi pembayaran telat.
-- 2) Memastikan status 'cancelled' diizinkan pada gtc_sibagi_payments.
-- 3) Menambah indeks untuk antrean polling adil (last_polled_at ASC NULLS FIRST) dan cek 1 QRIS aktif per user.
-- Aman dijalankan satu kali di Supabase SQL Editor; tidak mengubah fungsi gtc_credit_sibagi_payment yang sudah diaudit.

begin;

alter table public.gtc_sibagi_payments
  add column if not exists qr_message_id bigint,
  add column if not exists bot_expires_at timestamptz,
  add column if not exists poll_count integer not null default 0,
  add column if not exists last_polled_at timestamptz,
  add column if not exists last_provider_status text,
  add column if not exists last_error text,
  add column if not exists credit_source text,
  add column if not exists credited_at timestamptz,
  add column if not exists review_reason text,
  add column if not exists late_payment_alerted_at timestamptz;

-- Backfill batas waktu bot untuk baris lama yang belum memiliki bot_expires_at.
update public.gtc_sibagi_payments
set bot_expires_at = least(
  coalesce(created_at, now()) + interval '15 minutes',
  coalesce(expires_at, coalesce(created_at, now()) + interval '15 minutes')
)
where bot_expires_at is null;

-- Izinkan status 'cancelled' selain status bawaan ('pending','review','credited','expired').
do $$
declare
  r record;
begin
  for r in
    select conname
    from pg_constraint
    where conrelid = 'public.gtc_sibagi_payments'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table public.gtc_sibagi_payments drop constraint %I', r.conname);
  end loop;
end $$;

alter table public.gtc_sibagi_payments
  add constraint gtc_sibagi_payments_status_check
  check (status in ('pending', 'review', 'credited', 'expired', 'cancelled'));

create index if not exists idx_gtc_sibagi_payments_pending_poll
  on public.gtc_sibagi_payments (last_polled_at asc nulls first, created_at asc)
  where status = 'pending';

create index if not exists idx_gtc_sibagi_payments_user_pending
  on public.gtc_sibagi_payments (telegram_id, created_at desc)
  where status = 'pending';

create index if not exists idx_gtc_sibagi_payments_expired_late
  on public.gtc_sibagi_payments (last_polled_at asc nulls first, created_at desc)
  where status = 'expired' and late_payment_alerted_at is null;

commit;
