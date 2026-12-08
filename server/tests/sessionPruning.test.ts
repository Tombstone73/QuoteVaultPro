import fs from 'node:fs';
import { afterEach, expect, jest, test } from '@jest/globals';
import session from 'express-session';
import connectPg from 'connect-pg-simple';
import { SESSION_PRUNE_INTERVAL_MS, startDailySessionPruning } from '../services/sessionPruning';

afterEach(() => { jest.useRealTimers(); });

test('expired sessions are filtered on read and physical pruning runs daily', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-08T00:00:00Z'), doNotFake: ['nextTick'] });
  const queries: string[] = [];
  const pool = {
    query: async (statement: string) => {
      queries.push(statement);
      return { rows: [] };
    },
  };
  const PgStore = connectPg(session);
  const store = new PgStore({
    pool: pool as any,
    tableName: 'sessions',
    createTableIfMissing: false,
    pruneSessionInterval: false,
  });
  await new Promise<void>((resolve, reject) => store.get('expired-session', (error, value) => {
    if (error) reject(error);
    else {
      expect(value).toBeUndefined();
      resolve();
    }
  }));
  expect(queries[0]).toContain('expire >= to_timestamp($2)');
  const stop = startDailySessionPruning(store);
  await jest.advanceTimersByTimeAsync(SESSION_PRUNE_INTERVAL_MS - 1);
  expect(queries).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(queries[1]).toContain('DELETE FROM "sessions" WHERE expire < to_timestamp($1)');
  stop();
  await store.close();
});

test('both auth modes disable the store default prune timer', () => {
  for (const file of ['server/localAuth.ts', 'server/replitAuth.ts']) {
    const source = fs.readFileSync(file, 'utf8');
    expect(source).toContain('pruneSessionInterval: false');
    expect(source).toContain('startDailySessionPruning(sessionStore)');
  }
});
