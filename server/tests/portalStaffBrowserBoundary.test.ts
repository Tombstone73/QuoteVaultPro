import express from 'express';
import request from 'supertest';
import { expect, test } from '@jest/globals';
import { staffOperationsFor } from '../operations';
import { registerStaffPortalPreviewRoutes } from '../routes/staffPortalPreview.routes';
import { registerCustomerPortalAccessAdminRoutes } from '../routes/customerPortalAccess.routes';
import { buildStaffPortalPreviewSession } from '../services/staffPortalPreviewService';
import { portalOnboardingRowsToCsv } from '../services/customerPortalOnboardingService';

const app = express(); app.use(express.json());
const internal: express.RequestHandler = (req, _res, next) => {
  req.user = { id: 'staff', role: req.get('test-role') ?? 'employee' } as typeof req.user;
  const session={passport:{user:'staff'},staffPortalPreview:buildStaffPortalPreviewSession({actorUserId:req.get('test-owner')??'staff',organizationId:req.get('test-org')??'org',customerId:'cust',customerName:'private-customer'})};
  Object.assign(req,{session,sessionID:'browser',sessionStore:{get:(_id:string,cb:Function)=>cb(null,session)},isAuthenticated:()=>true,orgRole:'employee'});next();
};
const tenant: express.RequestHandler = (req, _res, next) => { req.organizationId = 'org'; next(); };
registerStaffPortalPreviewRoutes(app, { isAuthenticated: internal, tenantContext: tenant });
registerCustomerPortalAccessAdminRoutes(app, { isAuthenticated: internal, tenantContext: tenant, requireOrgOwnerAdmin: (_req, res) => { res.sendStatus(403); } });

test('employee preview remains session-bound and does not imply portal management', async () => {
  const result = await request(app).get('/api/portal/preview/session').expect(200);
  expect(result.body.data.customerId).toBe('cust');
  expect(result.headers['cache-control']).toContain('no-store');
  await request(app).get('/api/customers/cust/portal-access').expect(403);
  for (const [header, value] of [['test-org', 'foreign'], ['test-owner', 'other'], ['test-role', 'customer']]) {
    for (const req of [request(app).get('/api/portal/preview/session'), request(app).post('/api/portal/preview/end')]) {
      expect((await req.set(header, value).expect(403)).text).not.toContain('private-customer');
    }
  }
});

test('no customer, payment, session or bearer-artifact operation in the owner catalog', async () => {
  const ops = staffOperationsFor(app), owner = { organizationId: 'org', userId: 'staff', organizationRole: 'owner', permissions: [] };
  expect((await ops.discover(owner)).map(op => op.id).sort()).toEqual(['portal.access','portal.activate','portal.batches','portal.cancel-invite','portal.change_role','portal.companies','portal.exportOnboarding','portal.disable','portal.enable_companies','portal.suspend','portal.suspend_users','portal.invite_contact','portal.resend_invite','portal.reset_password','portal.onboarding_mail'].sort());
  await expect(ops.read('portal.exportOnboarding',{...owner,organizationRole:'member'},{})).rejects.toMatchObject({status:404});
  await expect(ops.read('portal.exportOnboarding',owner,{organizationId:'other'})).rejects.toMatchObject({status:400});
  for (const input of [{ accessId: 'x', token: 'secret' }, { accessId: 'x', organizationId: 'foreign' }, { accessId: 'x', portalSetupUrl: '/private' }]) {
    await expect(ops.preview('portal.suspend', owner, input)).rejects.toMatchObject({ status: 400 });
  }
  const csv = portalOnboardingRowsToCsv([{ companyName: '=1+1', contacts: [], warnings: [] } as any]);
  expect(csv).toContain(`"'=1+1"`);
});
