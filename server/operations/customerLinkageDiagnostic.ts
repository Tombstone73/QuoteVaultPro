import { z } from 'zod';
import { pool } from '../db';
import { defineStaffRead, StaffOperationError, type StaffOperationActor } from './index';

// Reuse the discovery predicate inside the data statement: role revocation
// between discovery/authorization and execution must not release any counts.
const actorSql = `SELECT m.organization_id FROM user_organizations m
  JOIN users u ON u.id = m.user_id JOIN organizations o ON o.id = m.organization_id
  WHERE m.organization_id = $1 AND m.user_id = $2 AND m.is_active
    AND m.role = $3 AND m.role IN ('owner', 'admin')
    AND u.account_type = 'INTERNAL_USER' AND u.role <> 'customer'
    AND o.delete_state = 'active' AND NOT o.is_archived AND o.status IN ('active','trial')`;

function eligible(actor: StaffOperationActor) {
  return process.env.NODE_ENV === 'development' && (actor.organizationRole === 'admin' || actor.organizationRole === 'owner')
    && actor.permissions.includes('assistant.internal_staff') && actor.permissions.includes('assistant.diagnostics.view');
}

export const customerLinkageDiagnostic = defineStaffRead({
  id: 'organization.diagnostics.customer_linkage',
  description: 'Development only: count user/customer linkage issues and quotes without a tenant customer. No credentials or account details.',
  transports: [{ method: 'GET', path: '/api/debug/user-customer-linkage' }],
  input: z.object({}).strict(),
  async available(a) {
    return eligible(a) && (await pool.query(actorSql, [a.organizationId, a.userId, a.organizationRole])).rows.length === 1;
  },
  authorize(a) { if (!eligible(a)) throw new StaffOperationError(403, 'Diagnostic unavailable'); },
  async read(a) {
    const { rows: [row] } = await pool.query(`WITH actor AS (${actorSql}), linkage AS (
      SELECT EXISTS (SELECT 1 FROM customers c WHERE c.organization_id = m.organization_id AND c.user_id = m.user_id) AS linked,
             EXISTS (SELECT 1 FROM customers c WHERE c.organization_id = m.organization_id AND c.user_id IS NULL
                       AND trim(u.email) <> '' AND lower(c.email) = lower(u.email)) AS candidate
      FROM actor a JOIN user_organizations m ON m.organization_id = a.organization_id AND m.is_active JOIN users u ON u.id = m.user_id
    ) SELECT (SELECT count(*) FROM linkage) AS "totalUsers",
             (SELECT count(*) FROM customers c WHERE c.organization_id = a.organization_id) AS "totalCustomers",
             (SELECT count(*) FROM linkage WHERE linked) AS "usersWithLinkedCustomer",
             (SELECT count(*) FROM linkage WHERE NOT linked AND candidate) AS "usersNeedingLink",
             (SELECT count(*) FROM quotes q WHERE q.organization_id = a.organization_id AND NOT EXISTS
               (SELECT 1 FROM customers c WHERE c.organization_id = q.organization_id AND c.id = q.customer_id)) AS "quotesWithoutTenantCustomer"
      FROM actor a`, [a.organizationId, a.userId, a.organizationRole]);
    if (!row) throw new StaffOperationError(403, 'Diagnostic unavailable');
    return { credentialsIncluded: false, summary: {
      totalUsers: Number(row.totalUsers), totalCustomers: Number(row.totalCustomers),
      usersWithLinkedCustomer: Number(row.usersWithLinkedCustomer), usersNeedingLink: Number(row.usersNeedingLink),
      quotesWithoutTenantCustomer: Number(row.quotesWithoutTenantCustomer),
    } };
  },
});
