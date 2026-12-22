import pg from 'pg';

import { parseTestDatabaseUrl, type TestDatabase } from './test-database';

const barrier = 54_054;

/**
 * Runs `start`, whose requests each consume the same invite, behind a barrier: every consumption
 * statement waits on an advisory lock that the barrier holds. A sign-up reaches that statement only
 * after its user lookup, so once `waiters` of them wait, all looked up the email before any created
 * the account. The barrier then releases them together and returns what `start` resolved to.
 */
export async function withConsumptionBarrier<T>(
  database: TestDatabase,
  start: () => Promise<T>,
  waiters = 2,
): Promise<T> {
  await database.pool.query(`
    CREATE FUNCTION test_consumption_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock_shared(${String(barrier)}); RETURN NULL; END $$;
    CREATE TRIGGER test_consumption_barrier BEFORE UPDATE ON stage_invite
      FOR EACH STATEMENT EXECUTE FUNCTION test_consumption_barrier();
  `);
  // Its own connection: the requests use the connections of the pool. Built inside the `try`, so a
  // failed connection still drops the trigger and the function.
  let holder: pg.Client | undefined;
  try {
    const client = new pg.Client({
      ...parseTestDatabaseUrl(process.env.CERTLAB_TEST_DATABASE_URL ?? ''),
      database: database.name,
    });
    holder = client;
    await client.connect();
    await client.query('SELECT pg_advisory_lock($1)', [barrier]);
    const pending = start();
    const waiting = async () => {
      const { rows } = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database
         WHERE l.locktype = 'advisory' AND l.objid = $1 AND NOT l.granted
           AND d.datname = current_database()`,
        [barrier],
      );
      return Number(rows[0]?.n ?? 0);
    };
    const deadline = Date.now() + 10_000;
    while ((await waiting()) < waiters) {
      if (Date.now() > deadline) throw new Error('the requests did not reach the barrier');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await client.query('SELECT pg_advisory_unlock($1)', [barrier]);
    return await pending;
  } finally {
    await holder?.end();
    await database.pool.query(`
      DROP TRIGGER test_consumption_barrier ON stage_invite;
      DROP FUNCTION test_consumption_barrier();
    `);
  }
}
