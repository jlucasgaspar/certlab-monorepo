-- Database roles of the API (LAB-52): runtime privileges on the tables, run by certlab_migrator after
-- every migration, in one transaction:
--   psql -X -v ON_ERROR_STOP=1 -1 -f apps/api/db/roles/grants.sql
--
-- certlab_migrator owns the tables, so it grants and revokes their privileges. The file first takes
-- every table and sequence privilege of certlab_app and of PUBLIC away, column privileges included,
-- so nothing reaches certlab_app through PUBLIC, and then grants
-- exactly the list below. So the result is the same on every run, and a table that a migration adds
-- stays closed to the runtime until a reviewed change lists it here. apps/api/test/db-roles.database.test.ts
-- fails when a table of the migrations is missing from this file. The decision and the order are in
-- docs/neon-stage-runbook.md#database-roles.

DO $who$
BEGIN
  IF current_user <> 'certlab_migrator' THEN
    RAISE EXCEPTION 'run grants.sql as certlab_migrator, not as %', current_user;
  END IF;
END
$who$;

-- A function that a migration creates is not executable by PUBLIC unless it is granted. A default
-- that PostgreSQL grants to PUBLIC can only be revoked globally, not per schema.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Only the relations that certlab_migrator owns: it cannot change the privileges of anything else,
-- and nothing else in the schema public is granted to certlab_app.
DO $reset$
DECLARE
  relation record;
BEGIN
  FOR relation IN
    SELECT c.oid::regclass AS name, c.relkind = 'S' AS is_sequence
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      AND c.relowner = current_user::regrole
  LOOP
    EXECUTE format('REVOKE ALL ON %s %s FROM PUBLIC, certlab_app',
      CASE WHEN relation.is_sequence THEN 'SEQUENCE' ELSE 'TABLE' END, relation.name);
  END LOOP;
END
$reset$;

-- Better Auth reads and writes these tables at runtime: sign-up, sign-in, sessions, password reset,
-- account deletion and the shared rate-limit counter.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "user", "account", "session", "verification", "rate_limit"
  TO certlab_app;

-- Invites: the runtime reads them and consumes one by setting consumed_at. It cannot create, delete
-- or change any other column; the maintainer command issues invites with another credential.
GRANT SELECT, UPDATE ("consumed_at") ON TABLE "stage_invite" TO certlab_app;
