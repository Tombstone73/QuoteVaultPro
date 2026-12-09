import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { assetLinks, assets, orderLineItems, orders } from '@shared/schema';
import { db } from '../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const orderTarget = z.object({ orderId: z.string().min(1).max(200), assetId: z.string().min(1).max(200) }).strict();
const lineTarget = orderTarget.extend({ lineItemId: z.string().min(1).max(200) });
type Target = z.infer<typeof orderTarget> & { lineItemId?: string };

async function authorize(actor: StaffOperationActor, input: Target, tx?: StaffOperationTransaction) {
  const store = tx ?? db;
  const order = store.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.id, input.orderId), eq(orders.organizationId, actor.organizationId))).limit(1);
  if (!(await (tx ? order.for('share') : order)).length) throw new StaffOperationError(404, 'Order not found');
  if (input.lineItemId) {
    const line = store.select({ id: orderLineItems.id }).from(orderLineItems)
      .where(and(eq(orderLineItems.id, input.lineItemId), eq(orderLineItems.orderId, input.orderId))).limit(1);
    if (!(await (tx ? line.for('share') : line)).length) throw new StaffOperationError(404, 'Line item not found');
  }
}

async function selectedLinks(actor: StaffOperationActor, input: Target, tx?: StaffOperationTransaction) {
  // A new FK link must wait until the reviewed set has been unlinked and committed.
  if (tx) await tx.select({ id: assets.id }).from(assets).where(and(eq(assets.id, input.assetId), eq(assets.organizationId, actor.organizationId))).for('update');
  const predicate = and(eq(assetLinks.organizationId, actor.organizationId), eq(assetLinks.assetId, input.assetId),
    eq(assetLinks.parentType, input.lineItemId ? 'order_line_item' : 'order'), eq(assetLinks.parentId, input.lineItemId ?? input.orderId));
  const query = (tx ?? db).select({ id: assetLinks.id, role: assetLinks.role, fileName: assets.fileName, fileRecordId: assets.fileRecordId }).from(assetLinks)
    .innerJoin(assets, and(eq(assets.id, assetLinks.assetId), eq(assets.organizationId, actor.organizationId)))
    .where(predicate).orderBy(assetLinks.id);
  const links = await (tx ? query.for('update') : query);
  if (!links.length) throw new StaffOperationError(404, 'Asset link not found');
  return { predicate, links };
}

const shared = {
  version: '1', available: (actor: StaffOperationActor) => actor.permissions.includes('assistant.internal_staff'), authorize,
  effects: ['Remove the selected parent links for every displayed role; retain the asset, variants and stored file'],
  async preview(actor: StaffOperationActor, input: Target, tx?: StaffOperationTransaction) {
    const { links } = await selectedLinks(actor, input, tx);
    const details = { ...input, fileName: links[0].fileName, fileRecordId: links[0].fileRecordId, links: links.map(({ id, role }) => ({ id, role })) };
    return { summary: `Unlink ${details.fileName} from ${input.lineItemId ? 'the order line' : 'the order'}`, details, revision: fingerprint(details) };
  },
  async execute(actor: StaffOperationActor, input: Target, tx: StaffOperationTransaction) {
    const { predicate, links } = await selectedLinks(actor, input, tx);
    await tx.delete(assetLinks).where(and(predicate, inArray(assetLinks.id, links.map(link => link.id))));
    return { success: true };
  },
};

export const unlinkOrderAsset = defineStaffProtected({ ...shared, id: 'documents.unlinkOrderAsset', input: orderTarget,
  description: 'Unlink an asset from the order itself, leaving line-item links untouched.',
  transports: [{ method: 'DELETE', path: '/api/orders/:orderId/assets/:assetId' }],
});
export const unlinkOrderLineAsset = defineStaffProtected({ ...shared, id: 'documents.unlinkOrderLineAsset', input: lineTarget,
  description: 'Unlink an asset from one line on its owning order, leaving other parent links untouched.',
  transports: [{ method: 'DELETE', path: '/api/orders/:orderId/line-items/:lineItemId/assets/:assetId' }],
});
