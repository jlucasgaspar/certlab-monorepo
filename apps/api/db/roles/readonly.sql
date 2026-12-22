-- Database roles of the API (LAB-62): the read-only metadata role of agents, run by the database owner
-- after bootstrap.sql, in one transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f apps/api/db/roles/readonly.sql
--
-- Creates certlab_readonly as a NOLOGIN role with a throwaway password, like bootstrap.sql does, and
-- lets it connect and resolve the names of the schema public. Nothing more: no privilege on a table,
-- column, sequence or function, so it reads the catalog (tables, columns, indexes) and no row. The
-- maintainer then resets its password in the Neon console and allows the login. The order is in
-- docs/neon-stage-runbook.md#read-only-metadata-role.
--
-- It is idempotent, and it never changes LOGIN or the password of a role that exists. It fails, and
-- changes nothing, when certlab_readonly can do more than this file gives it, PUBLIC included.

DO $create$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'certlab_readonly') THEN
    EXECUTE format('CREATE ROLE certlab_readonly NOLOGIN NOINHERIT PASSWORD %L',
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));
  END IF;
END
$create$;

DO $check$
DECLARE
  offending text;
BEGIN
  IF EXISTS (
    SELECT FROM pg_roles WHERE rolname = 'certlab_readonly'
      AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit)
  ) THEN
    RAISE EXCEPTION 'certlab_readonly has unexpected attributes'
      USING HINT = 'Drop the role and let this file create it.';
  END IF;

  SELECT string_agg(granted.rolname, ', ' ORDER BY granted.rolname) INTO offending
  FROM pg_auth_members AS m
  JOIN pg_roles AS granted ON granted.oid = m.roleid
  WHERE m.member = 'certlab_readonly'::regrole;
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'certlab_readonly is a member of: %', offending
      USING HINT = 'Revoke the membership, or drop the role and let this file create it.';
  END IF;
END
$check$;

-- Every privilege that the owner granted the role is revoked first, so the result is the same on every
-- run. bootstrap.sql already took every privilege of PUBLIC on the database and on public away.
DO $database$
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM certlab_readonly', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO certlab_readonly', current_database());
END
$database$;

REVOKE ALL ON SCHEMA public FROM certlab_readonly;
GRANT USAGE ON SCHEMA public TO certlab_readonly;

-- Fail closed on anything else, which the REVOKE above cannot remove when another role granted it:
-- a direct grant on any object (a grant option too, even on CONNECT and USAGE on public), an object
-- that the role owns, and any privilege that it holds through PUBLIC on the database, on a schema, on
-- a relation or function of a schema it can use, on a large object, a foreign data wrapper or server,
-- a tablespace or a parameter. USAGE of PUBLIC on types and languages stays, as built in. Default
-- privileges count too, for the role or for PUBLIC, globally or in public, since they open the
-- objects created later. Only a global row may keep the built-in defaults of PostgreSQL for PUBLIC
-- (EXECUTE on functions, USAGE on types), which the checks of existing objects below still cover; a
-- row of a schema adds to them, so any PUBLIC entry there is an explicit grant. The system
-- catalogs stay readable, as for every role: they hold metadata, not rows of the application.
DO $privileges$
DECLARE
  offending text;
BEGIN
  WITH me AS (
    SELECT 'certlab_readonly'::regrole::oid AS oid
  ),
  acls (object, acl) AS (
    SELECT 'database ' || datname, datacl FROM pg_database
    UNION ALL SELECT 'schema ' || nspname, nspacl FROM pg_namespace
    UNION ALL SELECT 'relation ' || oid::regclass::text, relacl FROM pg_class
    UNION ALL
    SELECT 'column ' || attrelid::regclass::text || '.' || attname, attacl FROM pg_attribute
    WHERE attacl IS NOT NULL
    UNION ALL SELECT 'function ' || oid::regprocedure::text, proacl FROM pg_proc
    UNION ALL SELECT 'type ' || oid::regtype::text, typacl FROM pg_type
    UNION ALL SELECT 'language ' || lanname, lanacl FROM pg_language
    UNION ALL SELECT 'foreign data wrapper ' || fdwname, fdwacl FROM pg_foreign_data_wrapper
    UNION ALL SELECT 'foreign server ' || srvname, srvacl FROM pg_foreign_server
    UNION ALL SELECT 'tablespace ' || spcname, spcacl FROM pg_tablespace
    UNION ALL SELECT 'parameter ' || parname, paracl FROM pg_parameter_acl
    UNION ALL SELECT 'large object ' || oid::text, lomacl FROM pg_largeobject_metadata
    UNION ALL
    SELECT 'default privileges of ' || pg_get_userbyid(defaclrole), defaclacl FROM pg_default_acl
  ),
  usable AS (
    SELECT n.oid FROM pg_namespace AS n, me
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND has_schema_privilege(me.oid, n.oid, 'USAGE')
  ),
  findings AS (
    SELECT a.privilege_type || ' granted on ' || acls.object AS finding
    FROM acls, aclexplode(acls.acl) AS a, me
    WHERE a.grantee = me.oid
      AND (a.is_grantable OR (acls.object, a.privilege_type) NOT IN (
        ('database ' || current_database(), 'CONNECT'), ('schema public', 'USAGE')))
    UNION
    SELECT a.privilege_type || ' granted to PUBLIC by default privileges of '
      || pg_get_userbyid(d.defaclrole)
      || CASE WHEN d.defaclnamespace = 0 THEN '' ELSE ' in schema ' || n.nspname END
    FROM pg_default_acl AS d
      LEFT JOIN pg_namespace AS n ON n.oid = d.defaclnamespace,
      aclexplode(d.defaclacl) AS a
    WHERE a.grantee = 0
      AND (d.defaclnamespace = 0 OR n.nspname = 'public')
      AND (d.defaclnamespace <> 0
        OR (d.defaclobjtype, a.privilege_type) NOT IN (('f', 'EXECUTE'), ('T', 'USAGE')))
    UNION
    SELECT 'owns ' || kind || ' ' || name
    FROM (
      SELECT 'relation' AS kind, oid::regclass::text AS name, relowner AS owner FROM pg_class
      UNION ALL SELECT 'schema', nspname, nspowner FROM pg_namespace
      UNION ALL SELECT 'function', oid::regprocedure::text, proowner FROM pg_proc
      UNION ALL SELECT 'database', datname, datdba FROM pg_database
      UNION ALL SELECT 'type', oid::regtype::text, typowner FROM pg_type
      UNION ALL SELECT 'large object', oid::text, lomowner FROM pg_largeobject_metadata
    ) AS owned, me
    WHERE owned.owner = me.oid
    UNION
    SELECT privilege || ' on database ' || current_database()
    FROM me, unnest(ARRAY['CREATE', 'TEMPORARY']) AS privilege
    WHERE has_database_privilege(me.oid, current_database(), privilege)
    UNION
    SELECT 'CREATE on schema ' || n.nspname
    FROM pg_namespace AS n, me
    WHERE has_schema_privilege(me.oid, n.oid, 'CREATE')
    UNION
    SELECT 'USAGE on schema ' || n.nspname
    FROM pg_namespace AS n JOIN usable USING (oid)
    WHERE n.nspname <> 'public'
    UNION
    SELECT p.privilege || ' on ' || c.oid::regclass::text
    FROM pg_class AS c JOIN usable ON usable.oid = c.relnamespace, me,
      unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER',
        'MAINTAIN']) AS p (privilege)
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND (has_table_privilege(me.oid, c.oid, p.privilege)
        OR (p.privilege IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
          AND has_any_column_privilege(me.oid, c.oid, p.privilege)))
    UNION
    SELECT p.privilege || ' on sequence ' || c.oid::regclass::text
    FROM pg_class AS c JOIN usable ON usable.oid = c.relnamespace, me,
      unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS p (privilege)
    WHERE c.relkind = 'S' AND has_sequence_privilege(me.oid, c.oid, p.privilege)
    UNION
    SELECT 'EXECUTE on function ' || f.oid::regprocedure::text
    FROM pg_proc AS f JOIN usable ON usable.oid = f.pronamespace, me
    WHERE has_function_privilege(me.oid, f.oid, 'EXECUTE')
    UNION
    SELECT p.privilege || ' on large object ' || l.oid::text
    FROM pg_largeobject_metadata AS l, me, unnest(ARRAY['SELECT', 'UPDATE']) AS p (privilege)
    WHERE has_largeobject_privilege(me.oid, l.oid, p.privilege)
    UNION
    SELECT 'USAGE on foreign data wrapper ' || w.fdwname
    FROM pg_foreign_data_wrapper AS w, me
    WHERE has_foreign_data_wrapper_privilege(me.oid, w.oid, 'USAGE')
    UNION
    SELECT 'USAGE on foreign server ' || s.srvname
    FROM pg_foreign_server AS s, me
    WHERE has_server_privilege(me.oid, s.oid, 'USAGE')
    UNION
    SELECT 'CREATE on tablespace ' || t.spcname
    FROM pg_tablespace AS t, me
    WHERE has_tablespace_privilege(me.oid, t.oid, 'CREATE')
    UNION
    SELECT p.privilege || ' on parameter ' || c.parname
    FROM pg_parameter_acl AS c, me, unnest(ARRAY['SET', 'ALTER SYSTEM']) AS p (privilege)
    WHERE has_parameter_privilege(me.oid, c.parname, p.privilege)
  )
  SELECT string_agg(finding, '; ' ORDER BY finding) INTO offending FROM findings;
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'certlab_readonly has unexpected privileges: %', offending
      USING HINT = 'Revoke the privilege with the role that granted it (PUBLIC included), or drop the role and let this file create it.';
  END IF;
END
$privileges$;
