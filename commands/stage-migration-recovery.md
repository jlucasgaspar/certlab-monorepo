# Fix a rejected migration timestamp

Unblock the journal guard when a migration has a timestamp the migrator would skip, without moving a migration that may already have run.

**Who runs it:** a Dev prepares the pull request; only the maintainer reads the database. Agents never read the database or the migrator credential. **Result:** a reviewed pull request whose push run migrates the moved entry.

**Rules:** change only an entry that never ran. `db:generate` does not fix it. Never edit `drizzle.__drizzle_migrations`. Stage is migrated only by an authorized run; applying SQL by hand does not replace it.

## Fix a rejected timestamp

1. **List applied migrations** from the `applied by this run` tags of every authorized run and the [migration evidence](../docs/stage-api-deploy.md#migration-evidence) in the issues.
2. **Classify each named entry:**
   - **Applied** (listed): restore its SQL file, its `when` and, for `out of order`, its position from the `Revision` that applied it.
   - **Pending** (never listed, and every run since its merge accounted for, none of them inconclusive): move it.
   - **Uncertain** (for example a run since its merge was inconclusive, even when a later retry printed `applied by this run: none`): stop and change no timestamp. A retry that applies nothing settles the current schema but does not prove which tags the earlier batch applied, and no run can settle it while the guard rejects the journal. The maintainer compares the `when` and SQL hash pairs with [Classify an uncertain migration](#classify-an-uncertain-migration) before any entry moves: restore an applied pair, move only a proven pending entry, and stop on an undetermined one.
3. **Move only pending entries.** Move each pending entry, with every pending entry after it, to the end of `entries` in their original order. Give each a `when` newer than the newest applied migration and strictly increasing (for example `date +%s000`, then +1 ms each), and renumber `idx`. `when` stays a JSON integer. Leave applied entries untouched.
4. **Check** with `pnpm --filter @certlab/api db:check` and `pnpm test` with the database tests.
5. After the merge, the push run migrates the moved entry.

Inconclusive runs are defined in [Schema revision](../docs/stage-api-deploy.md#schema-revision).

## Classify an uncertain migration

Use it in step 2 when an entry is uncertain. Change no timestamp until it ends.

1. The maintainer reads the applied journal, read-only, with the owner credential from the password manager in `psql` as in the [Neon runbook](../docs/neon-stage-runbook.md#maintainer-procedure): `SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY created_at;`.
2. List the candidate revisions: the checkout and the `Revision` of every authorized run that reached the migration step since the entry first reached `main`. For each entry that the error names, take its pair at each candidate revision, both from that same revision: the `when` of its tag in `git show <revision>:apps/api/migrations/meta/_journal.json`, and the hash `git show <revision>:apps/api/migrations/<tag>.sql | shasum -a 256`.
3. **Applied:** a row equals a pair of the entry, timestamp and hash together, and no other tag has that same pair at any candidate revision. That version ran: restore the SQL file and the `when` of that revision, so the original pair is back, and do not move the entry.
4. **Pending:** no row equals any pair of the entry at any candidate revision, no row has the hash of any of its versions under any timestamp, and every timestamp that the entry has at a candidate revision is either free of rows or held by a row that is proven to belong to another migration: its pair equals the pair of exactly one other tag at a candidate revision. Only then has it never run.
5. **Undetermined:** anything else, for example a row whose pair belongs to more than one tag, a row with the hash of one of its versions under another timestamp, or a row at one of its candidate timestamps whose origin is not proven (an applied migration whose tag was replaced and whose SQL changed, even only by a comment, leaves such a row). Keep the entry undetermined, leave every timestamp intact and do not open the fix. Record only the tags and the result of each comparison.

Only an entry classified **Pending** moves (step 3 of [Fix a rejected timestamp](#fix-a-rejected-timestamp)); an **Applied** one is restored; an **Undetermined** one stops the fix.
