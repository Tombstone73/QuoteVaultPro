import express from 'express';
import { expect, jest, test } from '@jest/globals';
import { staffOperationsFor } from '../operations';

const privateValue = 'not-for-staff-intent';
const enqueue = jest.fn(async (..._args: unknown[]) => undefined);
const update = jest.fn(async (..._args: unknown[]) => ({ epsLiveApiKey: privateValue }));
const manager = { organizationId: 'tenant-a', userId: 'staff-a', organizationRole: 'admin', permissions: [] };
const employee = { ...manager, organizationRole: 'employee' };
const store = { select: () => ({ from: () => ({ where: () => ({ limit: () => [{ settings: {} }] }) }) }) };
jest.unstable_mockModule('../db', () => ({ db: store }));
jest.unstable_mockModule('../tenantContext', () => ({ getRequestOrganizationId: (req: { organizationId: string }) => req.organizationId }));
jest.unstable_mockModule('../middleware/requireDeveloperAccess', () => ({ requireDeveloperAccess: jest.fn() }));
jest.unstable_mockModule('../quickbooksService', () => ({
  getQuickBooksCustomerMigrationSourceStatus: async () => ({ state: 'connected', connected: true, lastOAuthErrorDescription: privateValue }),
  getActiveConnection: async () => ({ id: 'connection-a', companyId: privateValue, refreshToken: privateValue }),
  queueSyncJobsForOrganization: enqueue,
}));
jest.unstable_mockModule('../workers/syncProcessor', () => ({}));
jest.unstable_mockModule('../services/quickbooksSyncQueueWorker', () => Object.fromEntries(['getQuickBooksSyncStabilityWindowMs', 'enqueueSelectedQuickBooksSyncForOrg', 'getQuickBooksSyncQueueCountsForOrg', 'listQuickBooksSyncQueueItemsForOrg', 'runSelectedQuickBooksSyncForOrg', 'runQuickBooksSyncWorkerForOrg'].map(key => [key, jest.fn()])));
jest.unstable_mockModule('../services/payments/paymentProvider.service', () => ({
  getLocalPaymentConfiguration: async () => ({ revision: 'r1', configuredProvider: 'none' }),
  updatePaymentSettings: update, createHostedSession: jest.fn(), recordHostedResult: jest.fn(), getPaymentSettings: jest.fn(), PaymentProviderError: Error,
}));

async function registry() {
  const app = express();
  const middleware = { isAuthenticated: jest.fn(), tenantContext: jest.fn(), isAdminOrOwner: jest.fn() };
  (await import('../routes/quickbooks.routes')).registerQuickBooksRoutes(app, middleware);
  (await import('../routes/paymentProvider.routes')).registerPaymentProviderRoutes(app, middleware);
  return staffOperationsFor(app);
}

test('discovery excludes OAuth, hosted handoffs and internal worker; QuickBooks status never returns diagnostics', async () => {
  const ops = await registry();
  expect((await ops.discover(employee)).map(o => o.id)).toEqual(['payments.provider_configuration']);
  expect((await ops.discover(manager)).map(o => o.id)).toEqual(['payments.provider_configuration', 'payments.update_provider_configuration', 'quickbooks.queue_pull', 'quickbooks.queue_push', 'quickbooks.status']);
  expect(JSON.stringify(await ops.read('quickbooks.status', manager, {}))).not.toContain(privateValue);
  await expect(ops.read('quickbooks.status', employee, {})).rejects.toThrow('unavailable');
});

test('review only proposes jobs; default push policy blocks even the writer; enqueue receives the canonical transaction', async () => {
  const ops = await registry();
  const input = { resources: ['customers', 'invoices'] };
  await expect(ops.preview('quickbooks.queue_push', manager, input)).rejects.toThrow('queue_only');
  await expect(ops.execute('quickbooks.queue_push', manager, input, store as any)).rejects.toThrow('queue_only');
  const preview = await ops.preview('quickbooks.queue_pull', manager, input);
  expect(JSON.stringify(preview)).not.toContain(privateValue);
  expect(enqueue).not.toHaveBeenCalled();
  await ops.execute('quickbooks.queue_pull', manager, input, store as any);
  expect(enqueue).toHaveBeenCalledWith('tenant-a', 'pull', input.resources, store);
});

test('payment settings prohibit credentials and URL input; preserve hosted-only mode and suppress private writer response', async () => {
  const ops = await registry();
  const id = 'payments.update_provider_configuration';
  for (const extra of [{ epsLiveApiKey: privateValue }, { epsLiveBaseUrl: privateValue }, { organizationId: 'another' }]) {
    await expect(ops.preview(id, manager, { epsEnabled: true, ...extra })).rejects.toThrow('contract');
  }
  await expect(ops.preview(id, employee, { epsEnabled: true })).rejects.toThrow('unavailable');
  await ops.preview(id, manager, { epsEnabled: true });
  expect(update).not.toHaveBeenCalled();
  expect(await ops.execute(id, manager, { epsEnabled: true }, store as any)).toBeUndefined();
  expect(update).toHaveBeenCalledWith('tenant-a', { epsEnabled: true, epsSupportedModes: ['hosted_cnp'] }, store);
});
