-- Jalankan sekali melalui Supabase SQL Editor. Jangan ekspos service role key ke klien.
create table if not exists public.users (
 telegram_id bigint primary key,
 username text,
 first_name text,
 referred_by bigint references public.users(telegram_id),
 trial_claimed_at timestamptz,
 created_at timestamptz not null default now()
);
create table if not exists public.wallets (
 telegram_id bigint primary key references public.users(telegram_id) on delete cascade,
 balance_idr bigint not null default 0 check (balance_idr >= 0),
 free_checks integer not null default 0 check (free_checks >= 0),
 updated_at timestamptz not null default now()
);
create table if not exists public.wallet_transactions (
 id bigint generated always as identity primary key,
 telegram_id bigint not null references public.users(telegram_id),
 kind text not null,
 amount_idr bigint not null default 0,
 free_checks_delta integer not null default 0,
 reference_id text unique,
 created_at timestamptz not null default now()
);
create table if not exists public.checks (
 id uuid primary key default gen_random_uuid(),
 telegram_id bigint not null references public.users(telegram_id),
 phone_e164 text not null,
 status text not null default 'pending' check (status in ('pending','success','failed','refunded')),
 charged_idr bigint not null default 0,
 used_free_check boolean not null default false,
 created_at timestamptz not null default now()
);
create table if not exists public.referrals (
 referred_telegram_id bigint primary key references public.users(telegram_id),
 referrer_telegram_id bigint not null references public.users(telegram_id),
 rewarded_at timestamptz,
 created_at timestamptz not null default now(),
 check (referred_telegram_id <> referrer_telegram_id)
);
create table if not exists public.topups (
 id uuid primary key default gen_random_uuid(),
 telegram_id bigint not null references public.users(telegram_id),
 amount_idr bigint not null check (amount_idr >= 1000),
 provider text,
 provider_invoice_id text unique,
 status text not null default 'pending' check (status in ('pending','paid','expired','failed')),
 created_at timestamptz not null default now(),
 paid_at timestamptz
);
-- Semua tabel privat; backend menggunakan service role secara server-side.
alter table public.users enable row level security;
alter table public.wallets enable row level security;
alter table public.wallet_transactions enable row level security;
alter table public.checks enable row level security;
alter table public.referrals enable row level security;
alter table public.topups enable row level security;
-- Atomic trial claim; hanya satu kali walau tombol ditekan berulang.
create or replace function public.claim_trial(p_telegram_id bigint)
returns boolean language plpgsql security definer set search_path = public as $$
begin
 update public.users set trial_claimed_at = now()
 where telegram_id = p_telegram_id and trial_claimed_at is null;
 if not found then return false; end if;
 update public.wallets set free_checks=free_checks+1, updated_at=now() where telegram_id=p_telegram_id;
 insert into public.wallet_transactions(telegram_id,kind,free_checks_delta,reference_id)
 values(p_telegram_id,'trial',1,'trial:'||p_telegram_id);
 return true;
end; $$;
revoke all on function public.claim_trial(bigint) from public, anon, authenticated;
grant execute on function public.claim_trial(bigint) to service_role;

-- Payment invoice allocation and settlement (server-side only).
alter table public.topups add column if not exists unique_code integer;
alter table public.topups add column if not exists total_amount bigint;
alter table public.topups add column if not exists expires_at timestamptz;
alter table public.topups add column if not exists notification_key text;
create unique index if not exists topups_notification_key_unique on public.topups(notification_key) where notification_key is not null;
create unique index if not exists topups_active_amount_unique on public.topups(total_amount) where status='pending';
create table if not exists public.payment_notifications (
 id bigint generated always as identity primary key,
 event_key text not null unique,
 raw_text text not null,
 parsed_amount bigint,
 status text not null default 'review',
 topup_id uuid,
 created_at timestamptz not null default now()
);
alter table public.payment_notifications enable row level security;
create or replace function public.create_topup(p_telegram_id bigint,p_amount bigint)
returns public.topups language plpgsql security definer set search_path=public as $$
declare v_code integer; v_row public.topups; v_i integer;
begin
 if p_amount < 1000 or p_amount > 1000000 then raise exception 'Invalid amount'; end if;
 -- Expire only invoices that have not been paid; avoid reuse for at least 24 hours.
 update topups set status='expired' where status='pending' and expires_at < now()-interval '24 hours';
 for v_i in 0..149 loop
  v_code := 151 + ((floor(random()*150)::integer + v_i) % 150);
  begin
   insert into topups(telegram_id,amount_idr,unique_code,total_amount,status,provider,expires_at)
   values(p_telegram_id,p_amount,v_code,p_amount+v_code,'pending','dana_macrodroid',now()+interval '15 minutes') returning * into v_row;
   return v_row;
  exception when unique_violation then null;
  end;
 end loop;
 raise exception 'All unique codes occupied for this amount';
end; $$;
revoke all on function public.create_topup(bigint,bigint) from public,anon,authenticated;
grant execute on function public.create_topup(bigint,bigint) to service_role;
create or replace function public.settle_topup(p_event_key text,p_raw_text text,p_amount bigint,p_verified boolean)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_trx public.topups; v_wallet bigint; v_count integer;
begin
 insert into payment_notifications(event_key,raw_text,parsed_amount,status)
 values(p_event_key,left(p_raw_text,4000),p_amount,'review') on conflict do nothing;
 if not found then return jsonb_build_object('status','duplicate'); end if;
 if not p_verified then return jsonb_build_object('status','review'); end if;
 select count(*) into v_count from topups where total_amount=p_amount and status='pending' and expires_at>=now();
 if v_count <> 1 then return jsonb_build_object('status','review'); end if;
 select * into v_trx from topups where total_amount=p_amount and status='pending' and expires_at>=now() for update;
 if not found then return jsonb_build_object('status','review'); end if;
 update topups set status='paid',paid_at=now(),notification_key=p_event_key where id=v_trx.id;
 update wallets set balance_idr=balance_idr+v_trx.amount_idr,updated_at=now()
 where telegram_id=v_trx.telegram_id returning balance_idr into v_wallet;
 if not found then raise exception 'Wallet not found'; end if;
 insert into wallet_transactions(telegram_id,kind,amount_idr,reference_id)
 values(v_trx.telegram_id,'topup',v_trx.amount_idr,'topup:'||v_trx.id::text);
 update payment_notifications set status='credited',topup_id=v_trx.id where event_key=p_event_key;
 return jsonb_build_object('status','credited','telegram_id',v_trx.telegram_id,'amount',v_trx.amount_idr,'balance',v_wallet);
end; $$;
revoke all on function public.settle_topup(text,text,bigint,boolean) from public,anon,authenticated;
grant execute on function public.settle_topup(text,text,bigint,boolean) to service_role;
