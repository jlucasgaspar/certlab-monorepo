-- Database roles of the API (LAB-52): bootstrap, run by the database owner before the first migration.
--
-- Creates certlab_migrator (migrations, direct endpoint) and certlab_app (runtime, pooled endpoint)
-- as NOLOGIN roles and sets their privileges on the database and on the schema public. It grants
-- nothing on tables: certlab_migrator creates and owns the tables, and grants.sql, run by
-- certlab_migrator after every migration, grants the runtime its table privileges. The maintainer
-- then resets each password in the Neon console and runs enable-login.sql. The order and the
-- reasons are in docs/neon-stage-runbook.md#database-roles.
--
-- Run it with psql, connected as the database owner to the database itself, in one transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f apps/api/db/roles/bootstrap.sql
-- It is idempotent, and it never changes LOGIN or the password of a role that exists. It fails, and
-- changes nothing, when a role with one of these names can do more than this file gives it.

-- Neon resets only the password of a role that has one. A new role gets a throwaway password that
-- the database generates and that nobody sees: it is built inside the block, so it is in no
-- statement text, and the console reset replaces it. NOLOGIN keeps the role unusable until then.
DO $bootstrap$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['certlab_migrator', 'certlab_app'] LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT PASSWORD %L', role_name,
        replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));
    END IF;
  END LOOP;
END
$bootstrap$;

-- Fail closed on a role that can do more than this file grants: an attribute such as CREATEROLE or
-- BYPASSRLS, or membership in any role (neon_superuser, pg_read_all_data, another certlab role).
DO $check$
DECLARE
  offending text;
BEGIN
  SELECT string_agg(rolname, ', ' ORDER BY rolname) INTO offending
  FROM pg_roles
  WHERE rolname IN ('certlab_migrator', 'certlab_app')
    AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit);
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'roles with unexpected attributes: %', offending
      USING HINT = 'Drop the role and let this file create it.';
  END IF;

  SELECT string_agg(member.rolname || ' in ' || granted.rolname, ', ' ORDER BY member.rolname)
    INTO offending
  FROM pg_auth_members AS m
  JOIN pg_roles AS member ON member.oid = m.member
  JOIN pg_roles AS granted ON granted.oid = m.roleid
  WHERE member.rolname IN ('certlab_migrator', 'certlab_app');
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'roles with unexpected memberships: %', offending
      USING HINT = 'Revoke the membership, or drop the role and let this file create it.';
  END IF;
END
$check$;

-- Database: no privilege for PUBLIC (by default it can connect and create temporary tables). The
-- runtime only connects. The migrator also has CREATE, because the Drizzle migrator runs
-- CREATE SCHEMA IF NOT EXISTS for its journal schema on every run, and PostgreSQL checks CREATE on
-- the database before it checks whether the schema exists. Every privilege that the owner granted
-- the two roles is revoked first, so the result is the same on every run.
DO $database$
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC, certlab_app, certlab_migrator',
    current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO certlab_app', current_database());
  EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO certlab_migrator', current_database());
END
$database$;

-- Schema public: no privilege for PUBLIC. The runtime can resolve names and nothing more; the
-- migrator creates the tables, so it owns them.
REVOKE ALL ON SCHEMA public FROM PUBLIC, certlab_app, certlab_migrator;
GRANT USAGE ON SCHEMA public TO certlab_app;
GRANT USAGE, CREATE ON SCHEMA public TO certlab_migrator;

-- Fail closed on any other privilege, which the REVOKE above cannot remove when another role granted
-- it: the effective privileges on this database and on public must be exactly the ones above, and
-- neither role may hold a direct grant, on a table or on one of its columns, on anything that
-- certlab_migrator does not own. certlab_app
-- owns nothing. The table privileges of certlab_app on the tables of certlab_migrator belong to
-- grants.sql.
DO $privileges$
DECLARE
  offending text;
BEGIN
  WITH roles AS (
    SELECT oid, rolname FROM pg_roles WHERE rolname IN ('certlab_migrator', 'certlab_app')
  ),
  migrator AS (
    SELECT oid FROM pg_roles WHERE rolname = 'certlab_migrator'
  ),
  grants AS (
    SELECT 'database ' || datname AS object, datacl AS acl FROM pg_database
    WHERE datname <> current_database()
    UNION ALL
    SELECT 'schema ' || nspname, nspacl FROM pg_namespace
    WHERE nspname <> 'public' AND nspowner <> (SELECT oid FROM migrator)
    UNION ALL
    SELECT 'relation ' || oid::regclass::text, relacl FROM pg_class
    WHERE relowner <> (SELECT oid FROM migrator)
    UNION ALL
    SELECT 'column ' || c.oid::regclass::text || '.' || a.attname, a.attacl
    FROM pg_attribute AS a JOIN pg_class AS c ON c.oid = a.attrelid
    WHERE c.relowner <> (SELECT oid FROM migrator) AND a.attacl IS NOT NULL
    UNION ALL
    SELECT 'function ' || oid::regprocedure::text, proacl FROM pg_proc
    WHERE proowner <> (SELECT oid FROM migrator)
    UNION ALL
    SELECT 'language ' || lanname, lanacl FROM pg_language
    UNION ALL
    SELECT 'foreign data wrapper ' || fdwname, fdwacl FROM pg_foreign_data_wrapper
    UNION ALL
    SELECT 'foreign server ' || srvname, srvacl FROM pg_foreign_server
    UNION ALL
    SELECT 'tablespace ' || spcname, spcacl FROM pg_tablespace
    UNION ALL
    SELECT 'parameter ' || parname, paracl FROM pg_parameter_acl
    UNION ALL
    SELECT 'large object ' || oid::text, lomacl FROM pg_largeobject_metadata
    WHERE lomowner <> (SELECT oid FROM migrator)
    UNION ALL
    SELECT 'default privileges of ' || pg_get_userbyid(defaclrole), defaclacl FROM pg_default_acl
    WHERE defaclrole <> (SELECT oid FROM migrator)
  ),
  findings AS (
    SELECT r.rolname || ': grant on ' || g.object AS finding
    FROM grants AS g, aclexplode(g.acl) AS a, roles AS r
    WHERE a.grantee = r.oid
    UNION
    SELECT 'certlab_app: owns ' || kind || ' ' || name
    FROM (
      SELECT 'relation' AS kind, oid::regclass::text AS name, relowner AS owner FROM pg_class
      UNION ALL SELECT 'schema', nspname, nspowner FROM pg_namespace
      UNION ALL SELECT 'function', oid::regprocedure::text, proowner FROM pg_proc
    ) AS owned
    WHERE owner = (SELECT oid FROM pg_roles WHERE rolname = 'certlab_app')
    UNION
    SELECT r.rolname || ': ' || p.privilege || ' on ' || p.object
    FROM roles AS r
    CROSS JOIN LATERAL (VALUES
      ('database', 'CREATE', has_database_privilege(r.oid, current_database(), 'CREATE'),
        r.rolname = 'certlab_migrator'),
      ('database', 'TEMPORARY', has_database_privilege(r.oid, current_database(), 'TEMPORARY'),
        false),
      ('schema public', 'CREATE', has_schema_privilege(r.oid, 'public', 'CREATE'),
        r.rolname = 'certlab_migrator')
    ) AS p(object, privilege, held, expected)
    WHERE p.held <> p.expected
  )
  SELECT string_agg(finding, '; ' ORDER BY finding) INTO offending FROM findings;
  IF offending IS NOT NULL THEN
    RAISE EXCEPTION 'roles with unexpected privileges: %', offending
      USING HINT = 'Revoke the privilege with the role that granted it, or drop the role and let this file create it.';
  END IF;
END
$privileges$;
