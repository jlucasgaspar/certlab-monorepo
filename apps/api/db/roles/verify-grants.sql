-- Database roles of the API (LAB-52): evidence of the runtime table privileges, read-only, as any role,
-- after the migration step has run grants.sql. One row per check; every `ok` must be true:
--   psql -X -v ON_ERROR_STOP=1 -f apps/api/db/roles/verify-grants.sql
--
-- Each privilege is checked on its own: has_table_privilege with a list of privileges is true when any
-- one of them is held. A forbidden privilege that also exists per column (INSERT, UPDATE, REFERENCES)
-- is checked with has_any_column_privilege, which is true for a table-level grant and for a grant on
-- any one column. has_column_privilege is true for a column when the table-level privilege is held, so
-- the per-column UPDATE checks also rule out a table-level UPDATE on stage_invite.

SELECT check_name, ok
FROM (
  SELECT format('certlab_app %s on %s', privilege, table_name),
    has_table_privilege('certlab_app', format('public.%I', table_name), privilege)
  FROM unnest(ARRAY['user', 'account', 'session', 'verification', 'rate_limit']) AS table_name,
    unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS privilege
  UNION ALL
  SELECT format('certlab_app no %s on %s', privilege, table_name),
    NOT has_table_privilege('certlab_app', format('public.%I', table_name), privilege)
  FROM unnest(ARRAY['user', 'account', 'session', 'verification', 'rate_limit', 'stage_invite'])
      AS table_name,
    unnest(ARRAY['TRUNCATE', 'TRIGGER', 'MAINTAIN']) AS privilege
  UNION ALL
  SELECT format('certlab_app no REFERENCES on any column of %s', table_name),
    NOT has_any_column_privilege('certlab_app', format('public.%I', table_name), 'REFERENCES')
  FROM unnest(ARRAY['user', 'account', 'session', 'verification', 'rate_limit', 'stage_invite'])
      AS table_name
  UNION ALL
  SELECT 'certlab_app SELECT on stage_invite',
    has_table_privilege('certlab_app', 'public.stage_invite', 'SELECT')
  UNION ALL
  SELECT 'certlab_app no INSERT on any column of stage_invite',
    NOT has_any_column_privilege('certlab_app', 'public.stage_invite', 'INSERT')
  UNION ALL
  SELECT 'certlab_app no DELETE on stage_invite',
    NOT has_table_privilege('certlab_app', 'public.stage_invite', 'DELETE')
  UNION ALL
  SELECT format('certlab_app %sUPDATE of stage_invite.%s',
      CASE WHEN attname = 'consumed_at' THEN '' ELSE 'no ' END, attname),
    has_column_privilege('certlab_app', 'public.stage_invite', attname, 'UPDATE')
      = (attname = 'consumed_at')
  FROM pg_attribute
  WHERE attrelid = 'public.stage_invite'::regclass AND attnum > 0 AND NOT attisdropped
  UNION ALL
  SELECT 'certlab_migrator owns every table of public',
    NOT EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tableowner <> 'certlab_migrator')
) AS checks (check_name, ok)
ORDER BY check_name;
