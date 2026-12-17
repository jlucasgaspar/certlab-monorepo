-- Database roles of the API (LAB-52): allow both roles to log in, run once by the database owner after
-- the maintainer reset their passwords in the Neon console:
--   psql -X -v ON_ERROR_STOP=1 -1 -f apps/api/db/roles/enable-login.sql
--
-- bootstrap.sql creates the roles NOLOGIN, with a throwaway password that nobody knows, because Neon
-- resets only the password of a role that has one. The console reset keeps NOLOGIN, so this file is
-- the last step. See docs/neon-stage-runbook.md#database-roles.

ALTER ROLE certlab_migrator LOGIN;
ALTER ROLE certlab_app LOGIN;
