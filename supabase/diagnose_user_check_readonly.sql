-- Read-only diagnosis of the exact request in the user's latest screenshot.
-- Does not display tags, tokens or keys and does not change balances/jobs.
select now() as checked_at,
       c.id, c.created_at, c.completed_at,
       c.status as request_status, c.charged_idr, c.used_free_check,
       c.delivery_status, c.result_text is not null as result_available,
       j.state as job_state, j.attempts as lookup_attempts, j.last_error,
       j.lease_until as lookup_lease_until,
       (j.lease_until > now()) as lookup_lease_active,
       d.state as sending_state, d.attempts as sending_attempts,
       d.lease_until as sending_lease_until,
       (select count(*) from public.gtc_wallet_transactions t
        where t.reference_id='manual_check:'||c.id::text) as ledger_count,
       (select coalesce(sum(t.amount_idr),0) from public.gtc_wallet_transactions t
        where t.reference_id='manual_check:'||c.id::text) as ledger_amount_idr
from public.gtc_manual_checks c
left join public.gtc_auto_jobs j on j.request_id=c.id
left join public.gtc_check_deliveries d on d.request_id=c.id
where c.id='c5d52e27-f3be-590f-8571-fcef9318b94a'::uuid;
