-- Read-only statistics RPC for the Telegram admin's /cek_total command.
-- Returns aggregates and Telegram IDs only; no phone numbers or check results.
begin;

create or replace function public.gtc_admin_check_usage_stats(p_telegram_id bigint default null)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select date_trunc('month', now() at time zone 'Asia/Bangkok')::date as month_start
  ), filtered as (
    select c.*
    from public.gtc_manual_checks c
    where p_telegram_id is null or c.telegram_id = p_telegram_id
  ), stats as (
    select
      count(*) filter (where f.status = 'completed') as total_completed,
      count(*) filter (
        where f.status = 'completed'
          and f.completed_at >= (b.month_start::timestamp at time zone 'Asia/Bangkok')
          and f.completed_at < ((b.month_start + interval '1 month')::timestamp at time zone 'Asia/Bangkok')
      ) as month_completed,
      count(*) filter (where f.status = 'pending') as pending,
      count(*) filter (where f.status = 'cancelled') as cancelled,
      count(distinct f.telegram_id) filter (where f.status = 'completed') as unique_users
    from filtered f cross join bounds b
  )
  select jsonb_build_object(
    'month', to_char(b.month_start, 'YYYY-MM'),
    'total_completed', s.total_completed,
    'month_completed', s.month_completed,
    'pending', s.pending,
    'cancelled', s.cancelled,
    'unique_users', s.unique_users,
    'top_users', case when p_telegram_id is not null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object(
        'telegram_id', u.telegram_id,
        'completed_count', u.completed_count
      ) order by u.completed_count desc, u.telegram_id)
      from (
        select c.telegram_id, count(*) as completed_count
        from public.gtc_manual_checks c
        where c.status = 'completed'
        group by c.telegram_id
        order by count(*) desc, c.telegram_id
        limit 10
      ) u
    ), '[]'::jsonb) end
  )
  from stats s cross join bounds b;
$$;

revoke all on function public.gtc_admin_check_usage_stats(bigint) from public, anon, authenticated;
grant execute on function public.gtc_admin_check_usage_stats(bigint) to service_role;

commit;
