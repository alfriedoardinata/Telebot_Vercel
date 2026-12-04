-- Run once in Supabase SQL Editor before deploying the updated bot code.
create table if not exists public.gtc_bot_settings (
  setting_key text primary key,
  setting_value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.gtc_bot_settings enable row level security;

revoke all privileges on table public.gtc_bot_settings from anon, authenticated;
grant all privileges on table public.gtc_bot_settings to service_role;

insert into public.gtc_bot_settings (setting_key, setting_value)
values (
  'bot_maintenance',
  jsonb_build_object(
    'enabled', false,
    'message', '⚠️ Bot sedang maintenance untuk pembaruan layanan. Permintaan cek sementara ditutup dan saldo tidak dipotong. Silakan coba lagi setelah maintenance selesai.'
  )
)
on conflict (setting_key) do nothing;
