import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { orderDeadlineStateSchema } from '@shared/orderDeadline';
import { boundedStaffDocument } from './boundedStaffDocument';
import { auditLogs, customers, quotes } from '@shared/schema';
import { db } from '../db';
import { planQuoteConversion, QuoteConversionSelectionError, readQuoteConversionSelection } from '../storage/quoteConversionSelection';
import { InboundOrdersRepository } from '../storage/inboundOrders.repo';
import { canonicalOrderOperations } from '../services/orders/canonicalOrderOperations';
import { defineStaffProtected, StaffOperationError } from './index';

const date = z.string().refine(value => Number.isFinite(Date.parse(value)), 'Invalid date').optional();
const input = z.object({ quoteId: z.string().min(1), poNumber: z.string().optional(), dueDate: date, promisedDate: date,
  selectedLineIds: z.array(z.string().min(1).max(160)).min(1).optional(),
  expectedSourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  priority: z.string().optional(), notesInternal: z.string().nullable().optional(), deadlineJson: boundedStaffDocument(orderDeadlineStateSchema).nullable().optional() }).strict();

export async function quoteConversionPreview(organizationId: string, quoteId: string, tx?: import("./index").StaffOperationTransaction) {
  const executor = tx ?? db;
  const [quote] = await executor.select().from(quotes).where(and(eq(quotes.organizationId, organizationId), eq(quotes.id, quoteId)));
  if (!quote) throw new StaffOperationError(404, "Quote not found");
  return { quote, selection: await readQuoteConversionSelection(executor, quote) };
}

export const quoteConversion = defineStaffProtected({ id: 'quotes.convert_to_order', version: '1', input,
  transports: [{method: 'POST', path: '/api/quotes/:id/convert-to-order'}],
  description: 'Create an order from selected whole quote lines by stable line ID. Omit selectedLineIds to convert all remaining active lines. Bundles move together.',
  effects: ['Create or reuse the order for the reviewed quote lines', 'Apply order intake and invoice policy', 'Link quote artwork and inbound evidence'],
  available: () => true, // The native route requires authenticated tenant context, not an admin role.
  async authorize({organizationId}, {quoteId}, tx) {
    if (tx) await new InboundOrdersRepository(tx as unknown as typeof db).lockQuoteLinkage(organizationId);
    const q = (tx ?? db).select({ id: quotes.id }).from(quotes).where(and(eq(quotes.organizationId, organizationId), eq(quotes.id, quoteId))).limit(1);
    if (!(await (tx ? q.for('update') : q)).length) throw new StaffOperationError(404, 'Quote not found');
  },
  async preview({organizationId}, {quoteId, ...overrides}, tx) {
    const { quote, selection } = await quoteConversionPreview(organizationId, quoteId, tx);
    try {
      const plan = planQuoteConversion(selection, overrides.selectedLineIds, overrides.expectedSourceFingerprint);
      return { revision: String(quote.revision), summary: plan.reuse ? `Reuse the order for quote ${quote.quoteNumber}.` :
        `Convert ${plan.lines.length} selected line(s) from quote ${quote.quoteNumber}.`,
        details: { quoteId, quoteNumber: quote.quoteNumber, status: quote.status, revision: quote.revision, customerId: quote.customerId,
          contactId: quote.contactId, linkedOrderId: plan.reuse, amounts: plan.amounts, overrides,
          sourceFingerprint: selection.preview.sourceFingerprint, lines: selection.preview.lines.filter(line => plan.lines.some(chosen => line.id === chosen.id)) } };
    } catch (error) {
      if (error instanceof QuoteConversionSelectionError) throw new StaffOperationError(error.statusCode, error.message);
      throw error;
    }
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
    const order=await canonicalOrderOperations.convertQuoteToOrder({organizationId:a.organizationId,actorUserId:a.userId,quoteId:quote.id,options:{...buyer,selectedLineIds:i.selectedLineIds,expectedSourceFingerprint:i.expectedSourceFingerprint,poNumber:i.poNumber,dueDate:i.dueDate?new Date(i.dueDate):undefined,promisedDate:i.promisedDate?new Date(i.promisedDate):undefined,priority:i.priority,notesInternal:i.notesInternal}},tx);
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
