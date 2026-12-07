import express from 'express';
import { createHash } from 'node:crypto';
import { afterAll, expect, test } from '@jest/globals';
import { db, pool } from '../db';
import { registerRoutes } from '../routes';
import { staffOperationsFor } from '../operations';
import { listAuthorizedStaffOperations } from '../services/assistant/cleanCapabilityGateway';
import { organizations, userOrganizations, users } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';

afterAll(() => pool.end());

test('normal staff route mounts preserve native read discovery independently of history coverage', async () => {
  const app = express();
  await registerRoutes(app);
  const staff = staffOperationsFor(app);
  const organizationId = '19000000-0000-4000-8000-000000000001';
  await db.insert(organizations).values({id:organizationId, slug:'staff-read-coverage', name:'Staff read coverage fixture'});
  const catalogs: Record<string,string[]> = {};
  const missingPolicies: Record<string,number> = {};
  for (const [index, role] of (['owner','admin','member','manager','employee'] as const).entries()) {
    const userId = `19000000-0000-4000-8000-00000000000${index+2}`;
    const organizationRole = role==='employee' ? 'member' : role;
    await db.insert(users).values({id:userId,email:`${userId}@example.invalid`,accountType:'INTERNAL_USER',role});
    await db.insert(userOrganizations).values({organizationId,userId,role:organizationRole});
    const actor = {organizationId,userId,organizationRole,permissions:resolveOrganizationRoleAuthority(organizationRole).grants};
    const catalog = (await listAuthorizedStaffOperations(actor,staff)).entries.filter(op=>op.kind==='read').map(op=>op.name);
    const coverage = await staff.readHistoryCoverage(actor);
    expect(coverage.offered).toEqual(catalog);
    expect(coverage.missingPolicy).not.toContain('orders.status_pills.catalog');
    for (const operation of ['customers.list','customers.detail','customers.contacts','customers.notes','customers.production_folder','catalog.product_types']) {
      expect(catalog).toContain(operation);
      expect(coverage.missingPolicy).not.toContain(operation);
    }
    missingPolicies[role] = coverage.missingPolicy.length;
    expect(catalog).toEqual(expect.arrayContaining(['orders.list','orders.lineItems','orders.status_pills.catalog','production.jobs.queue']));
    if (role==='owner' || role==='admin') expect(catalog).toContain('reports.dashboard.work_value');
    else expect(catalog).not.toContain('reports.dashboard.work_value');
    catalogs[role] = catalog;
  }
  if (process.env.PH_PRINT_STAFF_READ_CATALOG === '1') {
    for (const [role, catalog] of Object.entries(catalogs)) {
      const digest = createHash('sha256').update(catalog.join('\n')).digest('hex');
      console.log(`NATIVE_READ_SET ${role} ${catalog.length} ${digest} missingPolicy=${missingPolicies[role]}`);
    }
  }
});
