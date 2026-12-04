-- Run once in Supabase SQL Editor before deploying the support-chat bot code.
-- Support text is relayed through Telegram; this migration stores ticket metadata
-- and balance-credit audit data, not message transcripts.
begin;

create table if not exists public.gtc_support_tickets (
  id uuid primary key default gen_random_uuid(),
  telegram_id bigint not null references public.gtc_users(telegram_id),
  status text not null default 'open' check (status in ('open','closed')),
  awaiting_user_message boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz
);

create unique index if not exists gtc_support_one_open_ticket_per_user
  on public.gtc_support_tickets(telegram_id) where status='open';
create index if not exists gtc_support_tickets_updated_idx
  on public.gtc_support_tickets(updated_at desc);

alter table public.gtc_support_tickets enable row level security;
revoke all privileges on public.gtc_support_tickets from public, anon, authenticated;
grant all privileges on public.gtc_support_tickets to service_role;

alter table public.gtc_wallet_transactions add column if not exists note text;

create table if not exists public.gtc_support_credit_requests (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.gtc_support_tickets(id),
  telegram_id bigint not null references public.gtc_users(telegram_id),
  amount_idr bigint not null check (amount_idr between 1 and 1000000),
  note text not null default '',
  admin_telegram_id bigint not null,
  status text not null default 'pending' check (status in ('pending','credited','cancelled')),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

alter table public.gtc_support_credit_requests enable row level security;
revoke all privileges on public.gtc_support_credit_requests from public, anon, authenticated;
grant all privileges on public.gtc_support_credit_requests to service_role;

create or replace function public.gtc_open_support_ticket(p_telegram_id bigint)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_id uuid;
begin
  perform pg_advisory_xact_lock(p_telegram_id);
  if not exists(select 1 from public.gtc_users where telegram_id=p_telegram_id) then
    raise exception 'Pengguna belum terdaftar';
  end if;
  select id into v_id from public.gtc_support_tickets
    where telegram_id=p_telegram_id and status='open' for update;
  if not found then
    insert into public.gtc_support_tickets(telegram_id,status,awaiting_user_message)
      values(p_telegram_id,'open',true) returning id into v_id;
  else
    update public.gtc_support_tickets set awaiting_user_message=true,updated_at=now()
      where id=v_id;
  end if;
  return v_id;
end;
$$;

create or replace function public.gtc_claim_support_message(p_telegram_id bigint)
returns uuid language plpgsql security definer set search_path=public as $$
declare v_id uuid;
begin
  update public.gtc_support_tickets
    set awaiting_user_message=false,updated_at=now()
    where telegram_id=p_telegram_id and status='open'
    returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.gtc_close_support_ticket(
  p_ticket_id uuid,p_actor_id bigint,p_is_admin boolean default false
) returns boolean language plpgsql security definer set search_path=public as $$
begin
  update public.gtc_support_tickets set status='closed',awaiting_user_message=false,
    closed_at=now(),updated_at=now()
    where id=p_ticket_id and status='open'
      and (p_is_admin or telegram_id=p_actor_id);
  return found;
end;
$$;

create or replace function public.gtc_create_support_credit_request(
  p_ticket_id uuid,p_amount_idr bigint,p_note text,p_admin_telegram_id bigint
) returns uuid language plpgsql security definer set search_path=public as $$
declare v_ticket public.gtc_support_tickets%rowtype; v_id uuid; v_note text;
begin
  if p_amount_idr < 1 or p_amount_idr > 1000000 then
    raise exception 'Nominal harus antara Rp1 dan Rp1.000.000';
  end if;
  v_note:=left(trim(coalesce(p_note,'')),160);
  select * into v_ticket from public.gtc_support_tickets
    where id=p_ticket_id and status='open' for update;
  if not found then raise exception 'Tiket tidak ditemukan atau sudah ditutup'; end if;
  if not exists(select 1 from public.gtc_wallets where telegram_id=v_ticket.telegram_id) then
    raise exception 'Wallet pengguna tidak ditemukan';
  end if;
  insert into public.gtc_support_credit_requests(
    ticket_id,telegram_id,amount_idr,note,admin_telegram_id
  ) values (
    p_ticket_id,v_ticket.telegram_id,p_amount_idr,v_note,p_admin_telegram_id
  ) returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.gtc_confirm_support_credit(
  p_request_id uuid,p_admin_telegram_id bigint
) returns jsonb language plpgsql security definer set search_path=public as $$
declare r public.gtc_support_credit_requests%rowtype; v_balance bigint;
begin
  select * into r from public.gtc_support_credit_requests
    where id=p_request_id for update;
  if not found then raise exception 'Permintaan kredit tidak ditemukan'; end if;
  if r.admin_telegram_id<>p_admin_telegram_id then raise exception 'Admin tidak sesuai'; end if;
  if r.status='credited' then
    select balance_idr into v_balance from public.gtc_wallets where telegram_id=r.telegram_id;
    return jsonb_build_object('status','already_credited','ticket_id',r.ticket_id,
      'telegram_id',r.telegram_id,'amount',r.amount_idr,'balance',v_balance,'note',r.note);
  end if;
  if r.status<>'pending' then raise exception 'Permintaan kredit sudah dibatalkan'; end if;

  update public.gtc_wallets set balance_idr=balance_idr+r.amount_idr,updated_at=now()
    where telegram_id=r.telegram_id returning balance_idr into v_balance;
  if not found then raise exception 'Wallet pengguna tidak ditemukan'; end if;
  insert into public.gtc_wallet_transactions(telegram_id,kind,amount_idr,reference_id,note)
    values(r.telegram_id,'admin_credit',r.amount_idr,'support_credit:'||r.id::text,r.note);
  update public.gtc_support_credit_requests set status='credited',completed_at=now()
    where id=r.id and status='pending';
  if not found then raise exception 'Permintaan kredit gagal diselesaikan'; end if;
  return jsonb_build_object('status','credited','ticket_id',r.ticket_id,
    'telegram_id',r.telegram_id,'amount',r.amount_idr,'balance',v_balance,'note',r.note);
end;
$$;

create or replace function public.gtc_cancel_support_credit_request(
  p_request_id uuid,p_admin_telegram_id bigint
) returns boolean language plpgsql security definer set search_path=public as $$
begin
  update public.gtc_support_credit_requests set status='cancelled',completed_at=now()
    where id=p_request_id and admin_telegram_id=p_admin_telegram_id and status='pending';
  return found;
end;
$$;

revoke all on function public.gtc_open_support_ticket(bigint) from public,anon,authenticated;
revoke all on function public.gtc_claim_support_message(bigint) from public,anon,authenticated;
revoke all on function public.gtc_close_support_ticket(uuid,bigint,boolean) from public,anon,authenticated;
revoke all on function public.gtc_create_support_credit_request(uuid,bigint,text,bigint) from public,anon,authenticated;
revoke all on function public.gtc_confirm_support_credit(uuid,bigint) from public,anon,authenticated;
revoke all on function public.gtc_cancel_support_credit_request(uuid,bigint) from public,anon,authenticated;
grant execute on function public.gtc_open_support_ticket(bigint),
  public.gtc_claim_support_message(bigint),
  public.gtc_close_support_ticket(uuid,bigint,boolean),
  public.gtc_create_support_credit_request(uuid,bigint,text,bigint),
  public.gtc_confirm_support_credit(uuid,bigint),
  public.gtc_cancel_support_credit_request(uuid,bigint) to service_role;

commit;
