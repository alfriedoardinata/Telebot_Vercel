-- Additive follow-up to 20261023_auto_queue.sql. Pause triggers while deploying.
-- No existing billing/payment function is replaced; short results stay unchanged.
begin;
create table if not exists public.gtc_check_result_documents (
 request_id uuid primary key references public.gtc_manual_checks(id),
 full_text text not null check(length(btrim(full_text))>0 and length(full_text)<=200000),
 created_at timestamptz not null default now()
);
alter table public.gtc_check_result_documents enable row level security;
revoke all on public.gtc_check_result_documents from public,anon,authenticated;
grant all on public.gtc_check_result_documents to service_role;

create or replace function public.gtc_complete_auto_check_v2(p_id uuid,p_lease uuid,p_result text,p_full_result text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare outcome jsonb;
begin
 if p_full_result is null or length(btrim(p_full_result))=0 or length(p_full_result)>200000 then
   return jsonb_build_object('status','invalid_result');
 end if;
 outcome:=gtc_complete_auto_check(p_id,p_lease,p_result);
 if outcome->>'status'='completed' then
   -- Deliberately not ON CONFLICT: inconsistent existing data must roll back the
   -- debit/outbox rather than overwrite an already persisted result.
   insert into gtc_check_result_documents(request_id,full_text) values(p_id,p_full_result);
 end if;
 return outcome;
end; $$;

create or replace function public.gtc_claim_check_delivery_v2(p_telegram_id bigint default null)
returns jsonb language plpgsql security definer set search_path=public as $$
declare delivery jsonb; document_text text;
begin
 delivery:=gtc_claim_check_delivery(p_telegram_id);
 if delivery is null then return null; end if;
 select full_text into document_text from gtc_check_result_documents
 where request_id=(delivery->>'id')::uuid;
 return delivery||jsonb_build_object('document',document_text);
end; $$;
revoke all on function public.gtc_complete_auto_check_v2(uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.gtc_claim_check_delivery_v2(bigint) from public,anon,authenticated;
grant execute on function public.gtc_complete_auto_check_v2(uuid,uuid,text,text),
 public.gtc_claim_check_delivery_v2(bigint) to service_role;
commit;
