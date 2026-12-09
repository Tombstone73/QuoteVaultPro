import { beforeEach, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import type { AssistantOperatorTrustedContext } from '../services/assistant/operatorRuntime';

const createHostedSession = jest.fn<(...args: any[]) => Promise<any>>();
const recordHostedResult = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/payments/devHostedCheckout', () => ({ createHostedSession, recordHostedResult }));
jest.unstable_mockModule('../operations/currentStaffMembership', () => ({ hasCurrentStaffMembership: async () => true }));
jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false, probeDatabaseSchema: jest.fn() }));

const { registerPaymentProviderRoutes } = await import('../routes/paymentProvider.routes');
const { staffOperationsFor } = await import('../operations');
const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
const url = '/api/payments/eps/';
const org = 'org', userId = 'native-user';
function mount(user: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  const auth: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { claims: { sub: userId }, email: 'staff@example.invalid', ...user } }); next(); };
  const tenant: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId: org, orgRole: 'member' }); next(); };
  registerPaymentProviderRoutes(app, { isAuthenticated: auth, tenantContext: tenant, isAdminOrOwner: (_req: any, res: any) => res.sendStatus(403) });
  return app;
}
beforeEach(() => jest.clearAllMocks());

test('native session accepts original DEV input with no review, payment permission or staged handle', async () => {
  const data = { payment: { id: 'pending', status: 'pending' }, hostedPaymentUrl: 'https://eps.example.invalid/fixture', response: { pending: true } };
  createHostedSession.mockResolvedValueOnce(data);
  const receipt = await request(mount({ role: 'customer' })).post(url + 'hosted-session').send({ invoiceId: ' invoice ', amountCents: '2500' }).expect(200);
  expect(createHostedSession.mock.calls).toEqual([[{ organizationId: org, invoiceId: 'invoice', amountCents: 2500, actor: { userId, userName: 'staff@example.invalid' } }]]);
  expect(receipt.body).toEqual({ success: true, data });
});

const evidence = { paymentId: 'pending', result: 'approved', approvedAmountCents: 2500, epsTransactionId: 'fixture', authCode: 'fixture', tokenLast4: '1234' };
test.each([
  ...['owner', 'admin', 'manager', 'staff', 'employee'].map(role => ({ user: { role }, allowed: true })),
  ...['payments.record', 'payments:record', 'payment:record'].map(permission => ({ user: { role: 'customer', permissions: [permission] }, allowed: true })),
  { user: { orgRole: 'manager' }, allowed: true }, { user: { payments: { record: true } }, allowed: true },
  { user: { paymentPermissions: { record: true } }, allowed: true }, { user: { role: 'customer' }, allowed: false },
  { user: { permissions: ['payments.read'] }, allowed: false }, { user: { payments: { record: false } }, allowed: false },
])('DEV record authorization: $user => allowed=$allowed', async ({ user, allowed }) => {
  const data = { payment: { id: 'pending', status: 'captured' } };
  recordHostedResult.mockResolvedValue(data);
  const receipt = await request(mount(user)).post(url + 'record-hosted-result').send(evidence).expect(allowed ? 200 : 403);
  if (!allowed) {
    expect(receipt.body.code).toBe('PAYMENT_PERMISSION_REQUIRED');
    expect(recordHostedResult).not.toHaveBeenCalled();
  } else {
    expect(receipt.body).toEqual({ success: true, data });
    expect(recordHostedResult.mock.calls).toEqual([[{ ...evidence, organizationId: org, actor: { userId, userName: 'staff@example.invalid' } }]]);
  }
});

test('privileged discovery and direct dispatch omit the staged/reviewed hosted workflow, not all payments', async () => {
  const app = mount({ role: 'admin' });
  const actor = { userId, organizationId: org, organizationRole: 'admin', email: null, permissions: ['assistant.internal_staff', 'payments.record'] };
  const context = { scope: actor, actor, permissions: actor.permissions } as unknown as AssistantOperatorTrustedContext;
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: staffOperationsFor(app) });
  const prior = ['payments.prepareHostedEps', 'payments.startHostedEps', 'payments.hostedEpsStatus', 'payments.hostedResultCapture', 'payments.hostedAttestations', 'payments.applyHostedAttestation', 'eps.browserAttestation'];
  const names: string[] = [];
  let offset: number | null = 0;
  do {
    const page = await gateway.execute({ toolName: 'application.discover', arguments: { offset, limit: 5 }, context });
    expect(page.status).toBe('succeeded');
    const data = page.result!.data as { operations: { name: string }[]; nextOffset: number | null };
    names.push(...data.operations.map(op => op.name)); offset = data.nextOffset;
  } while (offset !== null);
  expect(names).toContain('payments.provider_configuration');
  for (const operation of prior) expect(names).not.toContain(operation);
  for (const operation of [...prior, ...['stage-attestation', 'start-reviewed', 'apply-attestation', 'hosted-session', 'record-hosted-result'].map(path => url + path)]) {
    const result = await gateway.execute({ toolName: 'application.dispatch', arguments: { operation, arguments: evidence }, context });
    // Unknown operation, not a schema rejection from a registered writer.
    expect(result).toMatchObject({ toolName: 'application.dispatch', status: 'rejected' });
    expect(result.presentation).toBeUndefined();
  }
  for (const path of ['stage-attestation', 'start-reviewed', 'apply-attestation']) await request(app).post(url + path).send(evidence).expect(404);
  expect(createHostedSession).not.toHaveBeenCalled(); expect(recordHostedResult).not.toHaveBeenCalled();
});
