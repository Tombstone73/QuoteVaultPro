import { expect, jest, test } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const pull = jest.fn(async (..._args:unknown[]) => undefined);
const where = jest.fn((predicate:SQL) => ({limit:async () => {
  const query = new PgDialect().sqlToQuery(predicate);
  expect(query.sql).toContain('"accounting_sync_jobs"."organization_id"');
  expect(query.sql).toContain('"accounting_sync_jobs"."status"');
  expect(query.params).toEqual(['pending','tenant-a']);
  return [{id:'own-pending',organizationId:'tenant-a',direction:'pull',resourceType:'customers'}];
}}));
jest.unstable_mockModule('../db',()=>({db:{select:()=>({from:()=>({where})})}}));
jest.unstable_mockModule('../quickbooksService',()=>({processPullCustomers:pull}));

test('manual worker pass requires a tenant and cannot select committed staff submissions or unrelated jobs',async()=>{
  const {triggerJobProcessing}=await import('../workers/syncProcessor');
  await expect(triggerJobProcessing('')).rejects.toThrow('Organization required');
  expect(where).not.toHaveBeenCalled();
  await triggerJobProcessing('tenant-a');
  expect(where).toHaveBeenCalledTimes(1);
  expect(pull).toHaveBeenCalledTimes(1);
  expect(pull).toHaveBeenCalledWith('own-pending','tenant-a');
});
