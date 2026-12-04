-- Read-only diagnosis for the request shown in the user's screenshot.
-- No contact tags, tokens or keys are returned. No balances are changed.
select c.id, c.status as request_status,
       c.charged_idr, c.used_free_check, c.delivery_status,
       c.result_text is not null as result_available,
       j.state as job_state, j.attempts as lookup_attempts, j.last_error,
       (j.lease_until > now()) as lookup_lease_active,
       d.state as sending_state, d.attempts as sending_attempts,
       (d.lease_until > now()) as sending_lease_active
from public.gtc_manual_checks c
left join public.gtc_auto_jobs j on j.request_id=c.id
left join public.gtc_check_deliveries d on d.request_id=c.id
where c.id='f254f3a7-cc37-55fa-a6ce-c4387da15a07'::uuid;
