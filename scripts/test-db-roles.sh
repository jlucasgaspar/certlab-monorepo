#!/usr/bin/env bash
# Checks the database roles and grants of the API (apps/api/db/roles, LAB-52) in a disposable
# PostgreSQL. It runs the real files the way stage runs them:
#   1. a database owner without superuser (like the Neon owner) runs bootstrap.sql, twice;
#   2. certlab_migrator applies the repository migrations (the journal under apps/api) in one
#      transaction, with a Drizzle journal table, then runs grants.sql, twice;
#   3. certlab_app and certlab_migrator connect and try what they may and may not do.
#
#   CERTLAB_TEST_DATABASE_URL=postgresql://postgres:<password>@127.0.0.1:<port>/postgres \
#     scripts/test-db-roles.sh
#
# The URL is a superuser of a throwaway server, for example `docker run --rm -e POSTGRES_PASSWORD=...
# -p 127.0.0.1::5432 postgres:18`. Only a host on this machine is accepted, and the roles certlab_app
# and certlab_migrator must not exist yet: the script creates them, with its own database, and drops
# them at the end. Without the variable it skips. It never prints the URL or a password.
# CERTLAB_MIGRATIONS_DIR overrides the migrations folder (the one that holds meta/_journal.json).
# Needs psql and jq.

set -euo pipefail

cd "$(dirname "$0")/.."

if [[ -z "${CERTLAB_TEST_DATABASE_URL:-}" ]]; then
  printf 'SKIP: CERTLAB_TEST_DATABASE_URL is not set; no database role checks ran.\n'
  exit 0
fi

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

url_pattern='^(postgres(ql)?://)(([^@/?#]*)@)?([^/?#]*)(/([^?#]*))?(\?[^#]*)?$'
[[ "$CERTLAB_TEST_DATABASE_URL" =~ $url_pattern ]] ||
  fail 'CERTLAB_TEST_DATABASE_URL must be a postgresql:// URL.'
scheme="${BASH_REMATCH[1]}"
userinfo="${BASH_REMATCH[4]}"
hostport="${BASH_REMATCH[5]}"
query="${BASH_REMATCH[8]}"
host="${hostport%:*}"
[[ "$hostport" == \[*\] ]] && host="$hostport"
case "$host" in
  localhost | 127.0.0.1 | '[::1]') ;;
  *) fail 'CERTLAB_TEST_DATABASE_URL must point to a disposable server on localhost.' ;;
esac
[[ "$query" =~ (host|hostaddr|service)= ]] && fail 'CERTLAB_TEST_DATABASE_URL must not set host, hostaddr or service.'

migrations="${CERTLAB_MIGRATIONS_DIR:-}"
if [[ -z "$migrations" ]]; then
  journals="$(find apps/api -name node_modules -prune -o -path '*/meta/_journal.json' -print)"
  [[ "$(grep -c . <<<"$journals")" == 1 ]] ||
    fail "expected one Drizzle journal (meta/_journal.json) under apps/api, found: ${journals:-none}."
  migrations="$(dirname "$(dirname "$journals")")"
fi
[[ -f "$migrations/meta/_journal.json" ]] || fail "no meta/_journal.json in $migrations."

database=certlab_roles_test
owner=certlab_test_owner
other=certlab_test_other
owner_password="$(openssl rand -hex 24)"
migrator_password="$(openssl rand -hex 24)"
app_password="$(openssl rand -hex 24)"

# psql as the superuser of the URL, on its own database or on the test database.
admin() {
  psql "$CERTLAB_TEST_DATABASE_URL" -X -q -At -v ON_ERROR_STOP=1 "$@"
}
admin_db() {
  psql "${scheme}${userinfo:+$userinfo@}${hostport}/${database}${query}" -X -q -At -v ON_ERROR_STOP=1 "$@"
}
# psql as a role of the test, on the test database. The password goes through the environment.
as_role() {
  local role="$1" password
  shift
  case "$role" in
    "$owner") password="$owner_password" ;;
    certlab_migrator) password="$migrator_password" ;;
    certlab_app) password="$app_password" ;;
    *) fail "unknown role $role" ;;
  esac
  PGPASSWORD="$password" psql "${scheme}${role}@${hostport}/${database}${query}" -X -q -At \
    -v ON_ERROR_STOP=1 "$@"
}

existing="$(admin -c "SELECT string_agg(rolname, ', ') FROM pg_roles
  WHERE rolname IN ('certlab_app', 'certlab_migrator', '$owner', '$other')")"
[[ -z "$existing" ]] || fail "roles already exist on this server: $existing. Use a fresh server."
[[ -z "$(admin -c "SELECT 1 FROM pg_database WHERE datname = '$database'")" ]] ||
  fail "database $database already exists on this server. Use a fresh server."

cleanup() {
  admin -c "DROP DATABASE IF EXISTS $database WITH (FORCE)" \
    -c "DROP ROLE IF EXISTS certlab_app" -c "DROP ROLE IF EXISTS certlab_migrator" \
    -c "DROP ROLE IF EXISTS $other" -c "DROP ROLE IF EXISTS $owner" >/dev/null 2>&1 ||
    printf 'WARN: cleanup of the test roles and database failed.\n' >&2
}
trap cleanup EXIT

passed=0
pass() {
  passed=$((passed + 1))
  printf 'ok   %s\n' "$*"
}

# The statement must succeed. It runs in a transaction that is rolled back.
expect_ok() {
  local role="$1" sql="$2" error
  if ! error="$(as_role "$role" -c '\set VERBOSITY terse' -c "BEGIN; $sql; ROLLBACK;" 2>&1 >/dev/null)"; then
    fail "$role should be allowed: $sql ($error)"
  fi
  pass "$role may: $sql"
}

# The statement must fail with insufficient_privilege (SQLSTATE 42501).
expect_denied() {
  local role="$1" sql="$2" error
  if error="$(as_role "$role" -c '\set VERBOSITY sqlstate' -c "BEGIN; $sql; ROLLBACK;" 2>&1 >/dev/null)"; then
    fail "$role should be denied: $sql"
  fi
  [[ "$error" == *42501* ]] || fail "$role got another error than insufficient_privilege for: $sql ($error)"
  pass "$role may not: $sql"
}

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

printf '==> Owner without superuser, like the Neon owner\n'
admin -v pw="$owner_password" <<SQL
CREATE ROLE $owner LOGIN CREATEROLE CREATEDB PASSWORD :'pw';
CREATE DATABASE $database OWNER $owner;
SQL
# An object of the owner, which the migrator must not reach.
as_role "$owner" -c 'CREATE TABLE public.owner_fixture (id int)'

printf '==> bootstrap.sql as the owner, twice\n'
as_role "$owner" -1 -f apps/api/db/roles/bootstrap.sql
as_role "$owner" -1 -f apps/api/db/roles/bootstrap.sql
pass 'bootstrap.sql ran twice as the database owner'

# The maintainer sets the passwords out of band; here the superuser does it.
admin -v mpw="$migrator_password" -v apw="$app_password" <<'SQL'
ALTER ROLE certlab_migrator PASSWORD :'mpw';
ALTER ROLE certlab_app PASSWORD :'apw';
SQL

attributes="$(admin -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('certlab_app', 'certlab_migrator')
  AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit)")"
[[ "$attributes" == 2 ]] || fail 'certlab_app and certlab_migrator do not have the expected attributes.'
pass 'both roles: LOGIN, NOINHERIT, no SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS'
memberships="$(admin -c "SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
  WHERE r.rolname IN ('certlab_app', 'certlab_migrator')")"
[[ "$memberships" == 0 ]] || fail 'certlab_app or certlab_migrator is a member of another role.'
pass 'both roles: member of no role'

printf '==> Migrations of %s as certlab_migrator, in one transaction\n' "$migrations"
batch="$(mktemp)"
trap 'rm -f "$batch"; cleanup' EXIT
# Same shape as the Drizzle migrator: journal schema and table first, then every migration and its
# journal row in one transaction.
cat >"$batch" <<'SQL'
CREATE SCHEMA IF NOT EXISTS "drizzle";
CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint);
BEGIN;
SQL
count=0
while IFS=$'\t' read -r tag when; do
  file="$migrations/$tag.sql"
  [[ -f "$file" ]] || fail "the journal lists $tag, but $file does not exist."
  cat "$file" >>"$batch"
  printf '\n;\nINSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES (%s, %s);\n' \
    "'$(sha256 "$file")'" "$when" >>"$batch"
  count=$((count + 1))
done < <(jq -r '.entries | sort_by(.idx)[] | [.tag, (.when | tostring)] | @tsv' "$migrations/meta/_journal.json")
printf 'COMMIT;\n' >>"$batch"
((count > 0)) || fail "the journal in $migrations lists no migration."
as_role certlab_migrator -f "$batch"
pass "certlab_migrator applied $count migration(s) and its journal"

printf '==> grants.sql as certlab_migrator, twice\n'
grants_error="$(as_role "$owner" -1 -f apps/api/db/roles/grants.sql 2>&1 >/dev/null)" &&
  fail 'grants.sql must refuse to run as another role than certlab_migrator.'
[[ "$grants_error" == *'run grants.sql as certlab_migrator'* ]] || fail "unexpected error: $grants_error"
pass 'grants.sql refuses to run as the owner'

# Privileges of certlab_app on every table of the schema public, and the owner of each table.
matrix_sql="$(cat <<'SQL'
SELECT coalesce(jsonb_object_agg(c.relname, jsonb_build_object(
  'owner', pg_get_userbyid(c.relowner),
  'table', (SELECT coalesce(jsonb_agg(p ORDER BY o), '[]') FROM unnest(
      ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'])
      WITH ORDINALITY AS u(p, o) WHERE has_table_privilege('certlab_app', c.oid, p)),
  'insert_columns', (SELECT coalesce(jsonb_agg(a.attname ORDER BY a.attnum), '[]') FROM pg_attribute a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege('certlab_app', c.oid, a.attnum, 'INSERT')),
  'update_columns', (SELECT coalesce(jsonb_agg(a.attname ORDER BY a.attnum), '[]') FROM pg_attribute a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege('certlab_app', c.oid, a.attnum, 'UPDATE')),
  'columns', (SELECT jsonb_agg(a.attname ORDER BY a.attnum) FROM pg_attribute a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped))), '{}')
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
SQL
)"

as_role certlab_migrator -1 -f apps/api/db/roles/grants.sql
first="$(admin_db -c "$matrix_sql")"
as_role certlab_migrator -1 -f apps/api/db/roles/grants.sql
second="$(admin_db -c "$matrix_sql")"
[[ "$first" == "$second" ]] || fail 'a second run of grants.sql changed the privileges.'
pass 'grants.sql ran twice as certlab_migrator with the same result'

printf '==> Privilege matrix of certlab_app\n'
# full: runtime DML. invite: read, and update consumed_at only. The fixture of the owner has none.
expected='{"user":"full","account":"full","session":"full","verification":"full","rate_limit":"full",
  "stage_invite":"invite","owner_fixture":"none"}'
report="$(jq -r --argjson expected "$expected" '
  (keys - ($expected | keys))[] as $t | "\($t): a table of the migrations that grants.sql and this test do not list",
  (($expected | keys) - keys)[] as $t | "\($t): expected table is missing",
  (to_entries[] | select($expected[.key] != null) | .key as $t | .value as $v | $expected[$t] as $kind
    | (if $kind == "none" then
        (if $v.table != [] or $v.update_columns != [] or $v.insert_columns != [] then "\($t): certlab_app has privileges" else empty end)
      else
        (if $v.owner != "certlab_migrator" then "\($t): owned by \($v.owner), not certlab_migrator" else empty end),
        (if $kind == "full" then
          (if $v.table != ["SELECT", "INSERT", "UPDATE", "DELETE"] then "\($t): table privileges \($v.table)" else empty end)
        else
          (if $v.table != ["SELECT"] then "\($t): table privileges \($v.table)" else empty end),
          (if $v.update_columns != ["consumed_at"] then "\($t): update columns \($v.update_columns)" else empty end),
          (if $v.insert_columns != [] then "\($t): insert columns \($v.insert_columns)" else empty end)
        end)
      end))
' <<<"$first")"
[[ -z "$report" ]] || fail "$report"
for table in user account session verification rate_limit; do
  pass "certlab_app on $table: SELECT, INSERT, UPDATE, DELETE only; owner certlab_migrator"
done
pass 'certlab_app on stage_invite: SELECT, and UPDATE of consumed_at only; owner certlab_migrator'
sequences="$(admin_db -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'S'
    AND (has_sequence_privilege('certlab_app', c.oid, 'USAGE') OR has_sequence_privilege('certlab_app', c.oid, 'SELECT')
      OR has_sequence_privilege('certlab_app', c.oid, 'UPDATE'))")"
[[ "$sequences" == 0 ]] || fail "certlab_app has privileges on $sequences sequence(s)."
pass 'certlab_app has no sequence privilege'

printf '==> certlab_app: runtime DML\n'
for table in user account session verification rate_limit; do
  first_column="$(jq -r --arg t "$table" '.[$t].columns[0]' <<<"$first")"
  expect_ok certlab_app "SELECT count(*) FROM \"$table\""
  expect_ok certlab_app "INSERT INTO \"$table\" SELECT * FROM \"$table\" WHERE false"
  expect_ok certlab_app "UPDATE \"$table\" SET \"$first_column\" = \"$first_column\" WHERE false"
  expect_ok certlab_app "DELETE FROM \"$table\" WHERE false"
  expect_denied certlab_app "TRUNCATE \"$table\""
done
# Rows of the real schema: a user with a session, then the deletion of the user, whose foreign keys
# delete the session (the referential actions run with the privileges of the table owner).
rows="$(as_role certlab_app <<'SQL'
INSERT INTO "user" (id, name, email, updated_at) VALUES ('lab52-user', 'Probe', 'probe@example.test', now());
INSERT INTO "session" (id, expires_at, token, updated_at, user_id)
  VALUES ('lab52-session', now() + interval '1 day', 'lab52-token', now(), 'lab52-user');
DELETE FROM "user" WHERE id = 'lab52-user';
SELECT count(*) FROM "session" WHERE id = 'lab52-session';
SQL
)"
[[ "$rows" == 0 ]] || fail 'deleting a user as certlab_app did not delete its session.'
pass 'certlab_app created a user and a session, and deleting the user deleted the session'

printf '==> certlab_app: invites\n'
# The migrator stands in for the maintainer command, which issues invites with another credential.
as_role certlab_migrator <<'SQL'
INSERT INTO "stage_invite" (email, token_hash, expires_at)
  VALUES ('invitee@example.test', repeat('a', 64), now() + interval '7 days');
SQL
consume='UPDATE "stage_invite" SET "consumed_at" = now()
  WHERE "token_hash" = repeat($$a$$, 64) AND "consumed_at" IS NULL AND "expires_at" > now() RETURNING 1'
[[ "$(as_role certlab_app -c "$consume" | grep -c .)" == 1 ]] || fail 'certlab_app could not consume a valid invite.'
pass 'certlab_app consumed a valid invite with a conditional update (one row)'
[[ "$(as_role certlab_app -c "$consume" | grep -c .)" == 0 ]] || fail 'certlab_app consumed the same invite twice.'
pass 'the second consumption of the same invite updated no row'
as_role certlab_migrator -c 'DELETE FROM "stage_invite"'
expect_ok certlab_app 'SELECT * FROM "stage_invite"'
expect_ok certlab_app 'UPDATE "stage_invite" SET "consumed_at" = now() WHERE "consumed_at" IS NULL AND false'
expect_denied certlab_app 'INSERT INTO "stage_invite" SELECT * FROM "stage_invite" WHERE false'
expect_denied certlab_app 'DELETE FROM "stage_invite" WHERE false'
expect_denied certlab_app 'TRUNCATE "stage_invite"'
while read -r column; do
  expect_denied certlab_app "UPDATE \"stage_invite\" SET \"$column\" = \"$column\" WHERE false"
done < <(jq -r '.stage_invite.columns[] | select(. != "consumed_at")' <<<"$first")

printf '==> certlab_app: no DDL and nothing outside its tables\n'
expect_denied certlab_app 'CREATE TABLE public.lab52_probe (id int)'
expect_denied certlab_app 'CREATE TEMP TABLE lab52_probe (id int)'
expect_denied certlab_app 'CREATE SCHEMA lab52_probe'
expect_denied certlab_app 'CREATE FUNCTION public.lab52_probe() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$'
expect_denied certlab_app 'CREATE INDEX lab52_probe ON "user" ("id")'
expect_denied certlab_app 'ALTER TABLE "user" ADD COLUMN lab52_probe int'
expect_denied certlab_app 'ALTER TABLE "stage_invite" DISABLE TRIGGER ALL'
expect_denied certlab_app 'DROP TABLE "stage_invite"'
expect_denied certlab_app 'DROP TABLE "user"'
expect_denied certlab_app 'SELECT * FROM "drizzle"."__drizzle_migrations"'
expect_denied certlab_app 'SELECT * FROM public.owner_fixture'
expect_denied certlab_app 'SET ROLE certlab_migrator'

printf '==> certlab_migrator: the migration scope\n'
expect_ok certlab_migrator 'CREATE TABLE public.lab52_probe (id int); ALTER TABLE public.lab52_probe ADD COLUMN note text; DROP TABLE public.lab52_probe'
expect_ok certlab_migrator 'ALTER TABLE "stage_invite" ADD COLUMN lab52_probe int'
expect_ok certlab_migrator 'CREATE SCHEMA IF NOT EXISTS "drizzle"'
expect_denied certlab_migrator 'CREATE ROLE lab52_probe'
expect_denied certlab_migrator 'ALTER ROLE certlab_app CREATEDB'
expect_denied certlab_migrator 'GRANT certlab_app TO certlab_migrator'
expect_denied certlab_migrator 'SET ROLE certlab_app'
expect_denied certlab_migrator 'SELECT * FROM public.owner_fixture'
expect_denied certlab_migrator 'DROP TABLE public.owner_fixture'
expect_denied certlab_migrator 'ALTER SCHEMA public OWNER TO certlab_migrator'
expect_denied certlab_migrator "ALTER DATABASE $database SET statement_timeout = 0"
expect_denied certlab_migrator 'CREATE EXTENSION file_fdw'
expect_denied certlab_migrator 'SELECT rolpassword FROM pg_authid'
if as_role certlab_migrator -c "CREATE DATABASE lab52_probe" >/dev/null 2>&1; then
  admin -c 'DROP DATABASE lab52_probe' >/dev/null
  fail 'certlab_migrator should be denied: CREATE DATABASE'
fi
pass 'certlab_migrator may not: CREATE DATABASE'

printf '==> A table that a migration adds stays closed to the runtime\n'
as_role certlab_migrator -c 'CREATE TABLE public.lab52_future (id int)'
as_role certlab_migrator -1 -f apps/api/db/roles/grants.sql
expect_denied certlab_app 'SELECT * FROM public.lab52_future'
expect_denied certlab_app 'INSERT INTO public.lab52_future VALUES (1)'
as_role certlab_migrator -c 'DROP TABLE public.lab52_future'
as_role certlab_migrator -c 'CREATE FUNCTION public.lab52_future() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$'
expect_denied certlab_app 'SELECT public.lab52_future()'
as_role certlab_migrator -c 'DROP FUNCTION public.lab52_future()'

printf '==> bootstrap.sql fails closed on a role with a membership\n'
admin -c "CREATE ROLE $other NOLOGIN" -c "GRANT $other TO certlab_app" >/dev/null
bootstrap_error="$(as_role "$owner" -1 -f apps/api/db/roles/bootstrap.sql 2>&1 >/dev/null)" &&
  fail 'bootstrap.sql must fail when certlab_app is a member of another role.'
[[ "$bootstrap_error" == *'roles with unexpected memberships'* ]] || fail "unexpected error: $bootstrap_error"
admin -c "REVOKE $other FROM certlab_app" >/dev/null
pass 'bootstrap.sql refuses a role that is a member of another role'

printf 'Database role checks passed (%s checks, PostgreSQL %s).\n' "$passed" \
  "$(admin -c 'SHOW server_version')"
