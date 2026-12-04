-- Migrasi broadcast skala besar (1.000 - 100.000+ pengguna):
-- Menambah kolom bot_blocked_at pada gtc_users agar akun yang memblokir bot
-- otomatis dilewati pada broadcast berikutnya (dan otomatis aktif lagi jika user /start lagi),
-- serta partial index agar query cursor telegram_id > last_telegram_id super cepat.
-- Jalankan SATU KALI di Supabase SQL Editor sebelum deploy kode terbaru.

begin;

alter table public.gtc_users
  add column if not exists bot_blocked_at timestamptz;

create index if not exists idx_gtc_users_broadcast_active
  on public.gtc_users (telegram_id asc)
  where bot_blocked_at is null;

commit;
