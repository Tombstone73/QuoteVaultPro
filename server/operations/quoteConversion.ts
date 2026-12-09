import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { orderDeadlineStateSchema } from '@shared/orderDeadline';
import { boundedStaffDocument } from './boundedStaffDocument';
import { auditLogs, customers, quoteLineItems, quotes } from '@shared/schema';
import { db } from '../db';
import { InboundOrdersRepository } from '../storage/inboundOrders.repo';
import { canonicalOrderOperations } from '../services/orders/canonicalOrderOperations';
import { defineStaffProtected, StaffOperationError } from './index';

const date = z.string().refine(value => Number.isFinite(Date.parse(value)), 'Invalid date').optional();
const input = z.object({ quoteId: z.string().min(1), poNumber: z.string().optional(), dueDate: date, promisedDate: date,
  priority: z.string().optional(), notesInternal: z.string().nullable().optional(), deadlineJson: boundedStaffDocument(orderDeadlineStateSchema).nullable().optional() }).strict();

export const quoteConversion = defineStaffProtected({ id: 'quotes.convert_to_order', version: '1', input,
  transports: [{method: 'POST', path: '/api/quotes/:id/convert-to-order'}],
  description: 'Convert the saved quote and its active lines into an order using native order intake.',
  effects: ['Create or reuse the linked order', 'Apply order intake and invoice policy', 'Link quote artwork and inbound evidence'],
  available: () => true, // The native route requires authenticated tenant context, not an admin role.
  async authorize({organizationId}, {quoteId}, tx) {
    if (tx) await new InboundOrdersRepository(tx as unknown as typeof db).lockQuoteLinkage(organizationId);
    const q = (tx ?? db).select({ id: quotes.id }).from(quotes).where(and(eq(quotes.organizationId, organizationId), eq(quotes.id, quoteId))).limit(1);
    if (!(await (tx ? q.for('update') : q)).length) throw new StaffOperationError(404, 'Quote not found');
  },
  async preview({organizationId}, {quoteId, ...overrides}, tx) {
    const ex = tx ?? db;
    const [quote] = await ex.select().from(quotes).where(and(eq(quotes.organizationId, organizationId), eq(quotes.id, quoteId)));
    const lines = await ex.select({id: quoteLineItems.id, product: quoteLineItems.productName, status: quoteLineItems.status, quantity: quoteLineItems.quantity, price: quoteLineItems.linePrice}).from(quoteLineItems).where(eq(quoteLineItems.quoteId, quote.id)).orderBy(asc(quoteLineItems.id));
    const active = lines.filter(l => l.status !== 'draft' && l.status !== 'canceled');
    if (!quote.convertedToOrderId && !active.length) throw new StaffOperationError(409, 'Quote has no active line items');
    return { revision: String(quote.revision), summary: quote.convertedToOrderId ? `Reuse the linked order for quote ${quote.quoteNumber}.` : `Convert quote ${quote.quoteNumber} with ${active.length} active lines.`,
      details: { quoteId, quoteNumber: quote.quoteNumber, status: quote.status, revision: quote.revision, customerId: quote.customerId, contactId: quote.contactId, total: quote.totalPrice, linkedOrderId: quote.convertedToOrderId, active, overrides } };
  },
  execute(actor, {quoteId, dueDate, promisedDate, ...options}, tx) {
    return canonicalOrderOperations.convertQuoteToOrder({ organizationId: actor.organizationId, actorUserId: actor.userId, quoteId,
      options: { ...options, priority: options.priority || 'normal', dueDate: dueDate ? new Date(dueDate) : undefined, promisedDate: promisedDate ? new Date(promisedDate) : undefined } }, tx);
  },
});

export const legacyQuoteConversion = defineStaffProtected({ ...quoteConversion, id:'orders.from_quote',
  transports:[{method:'POST',path:'/api/orders/from-quote/:quoteId'}],
  description:'Convert through legacy order intake with buyer selection and an order creation audit.',
  effects:[...quoteConversion.effects,'Record the legacy order creation audit'],
  input:input.omit({deadlineJson:true}).extend({customerId:z.string().nullable().optional(),contactId:z.string().nullable().optional()}),
  async preview(a,i,tx) {
    const base=await quoteConversion.preview(a,i,tx);
    const [quote]=await(tx??db).select().from(quotes).where(and(eq(quotes.organizationId,a.organizationId),eq(quotes.id,i.quoteId)));
    const buyer=await resolveBuyer(a,quote,i,tx);
    return {...base,details:{...base.details,buyer}};
  },
  async execute(a,i,tx) {
    const [quote]=await tx.select().from(quotes).where(and(eq(quotes.organizationId,a.organizationId),eq(quotes.id,i.quoteId)));
    const buyer=await resolveBuyer(a,quote,i,tx);
    const order=await canonicalOrderOperations.convertQuoteToOrder({organizationId:a.organizationId,actorUserId:a.userId,quoteId:quote.id,options:{...buyer,poNumber:i.poNumber,dueDate:i.dueDate?new Date(i.dueDate):undefined,promisedDate:i.promisedDate?new Date(i.promisedDate):undefined,priority:i.priority,notesInternal:i.notesInternal}},tx);
    await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.email,actionType:'CREATE',entityType:'order',entityId:order.id,entityName:order.orderNumber,description:`Created order ${order.orderNumber} from quote ${quote.quoteNumber}`,newValues:order as any});
    return order;
  },
});

async function resolveBuyer(a:import('./index').StaffOperationActor,q:typeof quotes.$inferSelect,i:{customerId?:string|null;contactId?:string|null},tx?:import('./index').StaffOperationTransaction){
  if(q.source==='customer_quick_quote') {
    if(q.customerId)return {customerId:q.customerId,contactId:null};
    if(!['owner','admin','manager','employee'].includes(a.organizationRole??'')) {
      const [linked]=await(tx??db).select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.userId,a.userId)));
      if(!linked)throw new StaffOperationError(400,'A customer account is required to convert this quick quote.');
      return {customerId:linked.id,contactId:null};
    }
    if(!i.customerId)throw new StaffOperationError(400,'Customer ID is required to convert this quote to an order');
    return {customerId:i.customerId,contactId:i.contactId??null};
  }
  const buyer={customerId:i.customerId===undefined?q.customerId:i.customerId,contactId:i.contactId===undefined?q.contactId:i.contactId};
  if(!buyer.customerId&&!buyer.contactId)throw new StaffOperationError(400,'Select a buyer before converting to an order.');
  return buyer;
}
