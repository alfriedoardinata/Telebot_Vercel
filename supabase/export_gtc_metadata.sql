-- Read-only: menghasilkan SATU baris JSON metadata, tanpa baris pengguna/saldo/kontak.
-- Run seluruh query ini di Supabase SQL Editor, lalu Export > JSON.
-- Tinjau definisi fungsi sebelum membagikan bila ada literal rahasia yang pernah
-- ditulis langsung dalam fungsi custom. Tidak perlu mengubah environment/key.
select jsonb_build_object(
  'tables', coalesce((
    select jsonb_agg(jsonb_build_object(
      'name', c.relname, 'rls_enabled', c.relrowsecurity
    ) order by c.relname)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and left(c.relname, 4) = 'gtc_'
      and c.relkind in ('r','p')
  ), '[]'::jsonb),
  'columns', coalesce((
    select jsonb_agg(jsonb_build_object(
      'table', table_name, 'name', column_name, 'type', data_type,
      'udt_name', udt_name, 'nullable', is_nullable, 'default', column_default
    ) order by table_name, ordinal_position)
    from information_schema.columns
    where table_schema = 'public' and left(table_name, 4) = 'gtc_'
  ), '[]'::jsonb),
  'constraints', coalesce((
    select jsonb_agg(jsonb_build_object(
      'table', c.relname, 'name', con.conname,
      'definition', pg_get_constraintdef(con.oid)
    ) order by c.relname, con.conname)
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and left(c.relname, 4) = 'gtc_'
  ), '[]'::jsonb),
  'indexes', coalesce((
    select jsonb_agg(jsonb_build_object(
      'table', tablename, 'name', indexname, 'definition', indexdef
    ) order by tablename, indexname)
    from pg_indexes where schemaname = 'public' and left(tablename, 4) = 'gtc_'
  ), '[]'::jsonb),
  'functions', coalesce((
    select jsonb_agg(jsonb_build_object(
      'name', p.proname, 'arguments', pg_get_function_identity_arguments(p.oid),
      'security_definer', p.prosecdef, 'definition', pg_get_functiondef(p.oid)
    ) order by p.proname, p.oid)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and left(p.proname, 4) = 'gtc_'
      and p.prokind = 'f'
  ), '[]'::jsonb),
  'triggers', coalesce((
    select jsonb_agg(jsonb_build_object(
      'table', c.relname, 'name', t.tgname, 'definition', pg_get_triggerdef(t.oid)
    ) order by c.relname, t.tgname)
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal and n.nspname = 'public'
      and left(c.relname, 4) = 'gtc_'
  ), '[]'::jsonb)
) as gtc_metadata;
