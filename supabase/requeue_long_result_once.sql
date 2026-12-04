-- Run ONLY after the long-result migration + new worker code are deployed.
-- Requeues the existing unpaid request; does not create another request/debit.
-- A later worker tick will charge normally only after a valid result is saved.
update public.gtc_auto_jobs j
set state='queued',lease_token=null,lease_until=null,last_error=null
from public.gtc_manual_checks c
where j.request_id=c.id
  and c.id='c5d52e27-f3be-590f-8571-fcef9318b94a'::uuid
  and c.status='pending' and c.charged_idr=0 and not c.used_free_check
  and j.state='manual' and j.last_error='invalid_result' and j.attempts<2
  and not exists(select 1 from public.gtc_wallet_transactions t where t.reference_id='manual_check:'||c.id::text)
  and not exists(select 1 from public.gtc_check_deliveries d where d.request_id=c.id)
returning j.request_id,j.state,j.attempts;
