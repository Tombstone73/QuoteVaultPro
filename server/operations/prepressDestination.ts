import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, orderLineItems, orders } from '@shared/schema';
import { canonicalProductionStationValues, readPrepressProductionDestinationOverride, writePrepressProductionDestinationOverride } from '@shared/productionStations';
import { db } from '../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

async function line(organizationId: string, lineItemId: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select({ specsJson: orderLineItems.specsJson, orderId: orders.id, updatedAt: orderLineItems.updatedAt })
    .from(orderLineItems).innerJoin(orders, eq(orderLineItems.orderId, orders.id))
    .where(and(eq(orderLineItems.id, lineItemId), eq(orders.organizationId, organizationId))).limit(1);
  const [row] = await (tx ? query.for('update', { of: orderLineItems }) : query);
  if (!row) throw new StaffOperationError(404, 'Line item not found');
  return row;
}

export const prepressDestination = defineStaffProtected({
  id: 'prepress.updateProductionDestination', version: '1',
  description: 'Set the production destination override for a prepress line, or restore automatic routing.',
  transports: [
    { method: 'PATCH', path: '/api/prepress/line-item/:lineItemId/production-destination' },
    { method: 'PATCH', path: '/api/prepress/line-item/:lineItemId/print-type' },
  ],
  effects: ['Update the production destination override and audit the change'],
  input: z.object({ lineItemId: z.string().regex(/^[\w-]{1,200}$/), destination: z.enum(['auto', ...canonicalProductionStationValues]), reason: z.string().max(4000).nullish() }).strict(),
  available: () => true, authorize: () => {},
  async authorizeReceipt(a, i, tx) { await line(a.organizationId, i.lineItemId, tx); },
  async preview(a, i, tx) {
    const row = await line(a.organizationId, i.lineItemId, tx);
    const previous = readPrepressProductionDestinationOverride(row.specsJson);
    return { summary: `Set production destination to ${i.destination}`, revision: fingerprint([row.orderId, row.updatedAt, previous]),
      details: { orderId: row.orderId, lineItemId: i.lineItemId, before: previous?.selectedStationKey ?? 'auto', after: i.destination, reason: i.reason ?? null } };
  },
  async execute(a, i, tx) {
    const row = await line(a.organizationId, i.lineItemId, tx);
    const selected = i.destination === 'auto' ? null : i.destination;
    const specsJson = writePrepressProductionDestinationOverride({ specsJson: row.specsJson, selectedStationKey: selected, actorUserId: a.userId, reason: i.reason });
    await tx.update(orderLineItems).set({ specsJson, updatedAt: new Date() }).where(and(eq(orderLineItems.id, i.lineItemId), eq(orderLineItems.orderId, row.orderId)));
    await tx.insert(auditLogs).values({ organizationId: a.organizationId, userId: a.userId, userName: a.email ?? null,
      actionType: 'UPDATE', entityType: 'order_line_item', entityId: i.lineItemId, entityName: `Line item ${i.lineItemId}`, description: 'Updated prepress production destination',
      oldValues: { productionDestination: readPrepressProductionDestinationOverride(row.specsJson)?.selectedStationKey ?? 'auto' },
      newValues: { productionDestination: i.destination, reason: i.reason ?? null }, ipAddress: a.ipAddress ?? null, userAgent: a.userAgent ?? null });
    return { success: true, data: { lineItemId: i.lineItemId, selectedProductionDestination: selected, destinationOverrideActive: selected !== null } };
  },
});
