-- Database roles of the API (LAB-52): bootstrap, run once per database by its owner.
--
-- Creates certlab_migrator (migrations, direct endpoint) and certlab_app (runtime, pooled
-- endpoint) and sets the privileges on the database and on the schema public. It sets no password
-- and grants nothing on tables: certlab_migrator creates and owns the tables, and
-- apps/api/db/roles/grants.sql, run by certlab_migrator after every migration, grants the runtime
-- its table privileges. The order and the reasons are in docs/neon-stage-runbook.md#database-roles.
--
-- Run it with psql, connected as the database owner to the database itself, in one transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f apps/api/db/roles/bootstrap.sql
-- It is idempotent: a second run changes nothing. It fails, and changes nothing, when a role with one
-- of these names already exists with more power than this file gives it, for example a role created
-- in the Neon console, which joins neon_superuser.

DO $bootstrap$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'certlab_migrator') THEN
    CREATE ROLE certlab_migrator LOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'certlab_app') THEN
    CREATE ROLE certlab_app LOGIN NOINHERIT;
  END IF;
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
    AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
      OR rolinherit OR NOT rolcanlogin);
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
-- the database before it checks whether the schema exists.
DO $database$
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO certlab_app', current_database());
  EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO certlab_migrator', current_database());
END
$database$;

-- Schema public: no privilege for PUBLIC. The runtime can resolve names and nothing more; the
-- migrator creates the tables, so it owns them.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO certlab_app;
GRANT USAGE, CREATE ON SCHEMA public TO certlab_migrator;
