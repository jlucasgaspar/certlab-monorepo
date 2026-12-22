-- Database roles of the API (LAB-62): the metadata queries of certlab_readonly, read-only. Three
-- statements: the tables, the columns and the indexes of the schema public:
--   psql -X -v ON_ERROR_STOP=1 -f apps/api/db/roles/inspect-schema.sql
--
-- They read the system catalogs, which every role can read. The information_schema views list only
-- the tables on which the role holds a privilege, so for certlab_readonly they list nothing; use these
-- queries, or a tool built on pg_catalog. See docs/neon-stage-runbook.md#read-only-metadata-role.

SELECT c.relname::text AS table_name, c.relkind::text AS kind
FROM pg_class AS c
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
ORDER BY 1;

SELECT c.relname::text AS table_name, a.attname::text AS column_name,
  format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
  pg_get_expr(d.adbin, d.adrelid) AS column_default
FROM pg_attribute AS a
JOIN pg_class AS c ON c.oid = a.attrelid
LEFT JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY 1, a.attnum;

SELECT tablename::text AS table_name, indexname::text AS index_name, indexdef AS definition
FROM pg_indexes
WHERE schemaname = 'public'
ORDER BY 1, 2;
