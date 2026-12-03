import { describe, expect, jest, test } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';

jest.unstable_mockModule('../db', () => ({ db: {} }));
const { countPendingApprovalQuotes } = await import('../services/approvalBadgeCount');

describe('pending approval count projection', () => {
  test('selects one aggregate with the canonical tenant and status predicate', async () => {
    let projection: Record<string, unknown> | undefined;
    let predicate: any;
    const runner = { select: (fields: Record<string, unknown>) => {
      projection = fields;
      return { from: () => ({ where: (condition: unknown) => {
        predicate = condition;
        return Promise.resolve([{ count: 7 }]);
      } }) };
    } };
    expect(await countPendingApprovalQuotes('tenant-a', runner as any)).toBe(7);
    expect(Object.keys(projection ?? {})).toEqual(['count']);
    const query = new PgDialect().sqlToQuery(predicate);
    expect(query.params).toEqual(['tenant-a', 'pending_approval']);
    expect(query.sql).toContain('"quotes"."organization_id"');
    expect(query.sql).toContain('"quotes"."status"');
  });

  test('returns zero for an empty tenant result', async () => {
    const runner = { select: () => ({ from: () => ({ where: () => Promise.resolve([{ count: 0 }]) }) }) };
    expect(await countPendingApprovalQuotes('empty', runner as any)).toBe(0);
  });
});
