import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '../db';

type Lease = { organizationId: string; resourceType: 'invoice' | 'payment'; resourceId: string; leaseOwner: string };
const leaseDurationMs = 10 * 60_000;

export async function claimQuickBooksSyncLease(input: Lease): Promise<boolean> {
  const expiresAt = new Date(Date.now() + leaseDurationMs);
  const result = await db.execute(sql`
    insert into quickbooks_sync_leases (organization_id, resource_type, resource_id, lease_owner, lease_expires_at)
    values (${input.organizationId}, ${input.resourceType}, ${input.resourceId}, ${input.leaseOwner}, ${expiresAt})
    on conflict (organization_id, resource_type, resource_id) do update
      set lease_owner = excluded.lease_owner, lease_expires_at = excluded.lease_expires_at, updated_at = now()
      where quickbooks_sync_leases.lease_expires_at <= now()
    returning resource_id
  `);
  return (Array.isArray(result) ? result : result.rows).length > 0;
}

export async function releaseQuickBooksSyncLease(input: Lease): Promise<void> {
  await db.execute(sql`delete from quickbooks_sync_leases where organization_id = ${input.organizationId}
    and resource_type = ${input.resourceType} and resource_id = ${input.resourceId} and lease_owner = ${input.leaseOwner}`);
}

export async function withQuickBooksTenderLease<T>(organizationId: string, tenderKey: string, work: () => Promise<T>) {
  const lease: Lease = { organizationId, resourceType: 'payment', resourceId: `tender:${tenderKey}`, leaseOwner: randomUUID() };
  if (!await claimQuickBooksSyncLease(lease)) {
    throw Object.assign(new Error('Another QuickBooks synchronization is already processing this tender.'), { code: 'QB_TENDER_BUSY' });
  }
  try { return await work(); }
  finally { await releaseQuickBooksSyncLease(lease).catch(() => undefined); }
}
