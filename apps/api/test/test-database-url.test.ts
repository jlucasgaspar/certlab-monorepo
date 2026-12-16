import { describe, expect, it } from 'vitest';

import { parseTestDatabaseUrl } from './helpers/test-database';

describe('test database URL', () => {
  it('turns a loopback URL into an explicit connection config', () => {
    expect(parseTestDatabaseUrl('postgres://postgres@127.0.0.1:5432/postgres')).toEqual({
      host: '127.0.0.1',
      port: 5432,
      user: 'postgres',
      password: undefined,
      database: 'postgres',
    });
    expect(parseTestDatabaseUrl('postgresql://tester:p%40ss@localhost/certlab')).toEqual({
      host: 'localhost',
      port: 5432,
      user: 'tester',
      password: 'p@ss',
      database: 'certlab',
    });
    expect(parseTestDatabaseUrl('postgres://postgres@[::1]:54318/postgres')).toMatchObject({
      host: '::1',
      port: 54318,
    });
  });

  it.each([
    ['a remote host', 'postgres://postgres@db.example.com:5432/postgres'],
    [
      'a host override in the query string',
      'postgres://postgres@127.0.0.1/postgres?host=db.example.com',
    ],
    [
      'connection options in the query string',
      'postgres://postgres@127.0.0.1/postgres?options=-c%20x=1',
    ],
    ['a socket path as host', 'postgres://postgres@%2Ftmp/postgres'],
    ['another protocol', 'mysql://postgres@127.0.0.1/postgres'],
    ['no user', 'postgres://127.0.0.1/postgres'],
    ['no database', 'postgres://postgres@127.0.0.1/'],
    ['a fragment', 'postgres://postgres@127.0.0.1/postgres#x'],
  ])('refuses %s', (_case, value) => {
    expect(() => parseTestDatabaseUrl(value)).toThrow(/CERTLAB_TEST_DATABASE_URL must be/);
  });
});
