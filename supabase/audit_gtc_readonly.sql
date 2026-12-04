-- Diagnosis metadata saja. Tidak membaca baris pengguna/saldo/kontak dan tidak mengubah database.
-- Jalankan melalui Supabase SQL Editor pada project yang digunakan bot.

-- 1. Keberadaan tabel yang dirujuk backend.
select name as expected_table, to_regclass('public.' || name) is not null as exists_in_public
from unnest(array[
  'gtc_users','gtc_wallets','gtc_wallet_transactions','gtc_referrals',
  'gtc_topups','gtc_payment_notifications','gtc_sibagi_payments','gtc_manual_checks'
]) as names(name);

-- 2. Kolom, tipe, default dan nullability. Tidak memuat data baris.
select table_name, column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and left(table_name, 4) = 'gtc_'
order by table_name, ordinal_position;

-- 3. Constraint dan index untuk menilai deduplikasi dan konsistensi saldo.
select c.relname as table_name, con.conname as constraint_name,
       pg_get_constraintdef(con.oid) as definition
from pg_constraint con
join pg_class c on c.oid = con.conrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and left(c.relname, 4) = 'gtc_'
order by c.relname, con.conname;

select tablename, indexname, indexdef
from pg_indexes
where schemaname = 'public' and left(tablename, 4) = 'gtc_'
order by tablename, indexname;

-- 4. Definisi fungsi backend. Tinjau hasil sebelum membagikan: fungsi custom
-- dapat saja berisi literal rahasia jika sebelumnya ditulis demikian.
select p.proname as function_name,
       pg_get_function_identity_arguments(p.oid) as arguments,
       p.prosecdef as security_definer,
       pg_get_functiondef(p.oid) as definition
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and left(p.proname, 4) = 'gtc_'
  and p.prokind = 'f'
order by p.proname, arguments;

-- 5. Status RLS, tanpa membuka policies baru atau hak akses.
select c.relname as table_name, c.relrowsecurity as rls_enabled
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and left(c.relname, 4) = 'gtc_'
  and c.relkind in ('r', 'p')
order by c.relname;
