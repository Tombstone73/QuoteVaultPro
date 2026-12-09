import { z } from 'zod';
import { purchaseOrderCompletionSchema, purchaseOrderLink } from '@shared/purchaseOrderCompletion';

const line = z.object({id:z.string(), quantityReceived:z.string(), purchaseUnit:z.string().nullable()});

function receiptAction(before: unknown, after: unknown) {
  const prior = z.array(line).safeParse(before);
  const current = z.array(line).safeParse(after);
  if (prior.success && current.success) {
    const previous = new Map(prior.data.map(row => [row.id, Number(row.quantityReceived)]));
    const changes = current.data.map(row => ({
      unit: row.purchaseUnit,
      quantity: Math.round((Number(row.quantityReceived) - Number(previous.get(row.id))) * 100) / 100,
    })).filter(row => row.quantity > 0);
    const unit = changes[0]?.unit;
    if (unit && changes.every(change => change.unit === unit)) {
      const quantity = Math.round(changes.reduce((total, row) => total + row.quantity, 0) * 100) / 100;
      const label = unit.replaceAll('_', ' ');
      const plural = label.endsWith('foot') ? label.replace(/foot$/, 'feet') : label + 's';
      return `Received ${quantity} ${quantity === 1 || unit === 'each' ? label : plural} against`;
    }
  }
  return 'Recorded receipt against';
}

export function purchaseOrderCompletion(operation: string, raw: unknown, priorLines: unknown) {
  if (!operation.startsWith('purchase_orders.')) return;
  const parsed = z.object({id:z.string().optional(), purchaseOrderId:z.string().optional(), poNumber:z.string(),
    outcome:z.enum(['created','associated','duplicate']).optional(), lineItems:z.unknown()}).safeParse(raw);
  if (!parsed.success) return;
  const result = parsed.data;
  let id = result.id;
  let action: string;
  switch (operation) {
    case 'purchase_orders.create': action = 'Created draft'; break;
    case 'purchase_orders.issue': action = 'Issued'; break;
    case 'purchase_orders.receive': action = receiptAction(priorLines, result.lineItems); break;
    case 'purchase_orders.apply_vendor_document':
    case 'purchase_orders.separate_vendor_draft':
      if (!result.outcome) return;
      id = result.purchaseOrderId;
      action = {created:'Created draft', associated:'Attached document to', duplicate:'Document already linked to'}[result.outcome];
      break;
    default: return;
  }
  if (!id) return;
  return purchaseOrderCompletionSchema.safeParse({action, number:result.poNumber, href:purchaseOrderLink(id,result.poNumber).href}).data;
}
