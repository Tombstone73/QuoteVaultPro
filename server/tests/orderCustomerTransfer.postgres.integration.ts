import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import {
  auditLogs, customerAccountCreditApplications, customerAccountCredits, customerContactLinks, customerContacts, customerPortalAccess, customers, customerStatementSnapshots, invoiceEmailCampaigns, invoiceEmailDeliveryJobs,
  invoiceEmailLogs, invoiceGuestPaymentTokens, invoiceLineItems, invoices, lineItemProofApprovals, lineItemProofVersions, orderAttachments,
  orderLineItems, orders, organizations, payments, pickupTickets, portalFollowUpItems, products, productionJobs, proofAccessTokens, quotes,
  shipmentOrders, shipments, stripeRefundRequests, users, organizationAiSettings,userOrganizations,
} from "@shared/schema";
import { db, pool } from "../db";
import { sha256Hex } from "../lib/tokenHash";
import { sendManualInvoiceReminder } from "../invoiceReminderJob";
import { markInvoiceSentCanonical, voidManualPaymentCanonical } from "../invoicesService";
import { registerBillingOwnershipRoutes } from "../routes/billingOwnership.routes";
import { canonicalOrderOperations } from "../services/orders/canonicalOrderOperations";
import { ORDER_CUSTOMER_TRANSFER_STALE } from "@shared/orderCustomerTransfer";
import { getBillingOwnershipReview } from "../services/billingOwnershipReview.service";
import { applyCustomerCredit, issueCustomerCredit, reverseCustomerCredit, reverseCustomerCreditApplication } from "../services/billing/customerAccountCreditOperations";
import { getGuestInvoice } from "../services/guestInvoicePayment.service";
import { getPortalInvoice, getPortalOrder } from "../services/portal.service";
import { previewOrderCustomerTransfer, transferOrderCustomer } from "../services/orders/orderCustomerTransfer";
import { safeTestDatabaseUrl } from "./helpers/safeTestDatabase";

const testUrl = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!testUrl || new URL(testUrl).hostname !== "127.0.0.1" || process.env.DATABASE_URL !== testUrl) {
  throw new Error("Order transfers require the disposable PostgreSQL runner.");
}
const organizationId = randomUUID(), otherOrgId = randomUUID(), actorUserId = randomUUID();
const previousId = randomUUID(), nextId = randomUUID(), foreignId = randomUUID(), formerContact = randomUUID(), productId = randomUUID();
const actor = { organizationId, actorUserId, actorOrgRole: "admin" };
let sequence = 21000;
const app = express();
app.use(express.json());
registerBillingOwnershipRoutes(app, {
  isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: actorUserId }; next(); },
  tenantContext: (req: any, _res: any, next: any) => {
    req.organizationId = organizationId;
    req.actorOrgRole = req.headers["x-test-role"] ?? "admin";
    next();
  },
});

beforeAll(async () => {
  await db.insert(organizations).values([
    { id: organizationId, name: "Transfer tests", slug: organizationId },
    { id: otherOrgId, name: "Separate tenant", slug: otherOrgId },
  ]);
  await db.insert(users).values({ id: actorUserId, email: "transfer-admin@example.invalid" });
  await db.insert(customers).values([
    { id: previousId, organizationId, companyName: "Original Customer", email: "original@example.invalid" },
    { id: nextId, organizationId, companyName: "Correct Customer", email: "correct@example.invalid",
      shippingStreet1: "10 Correct Way", shippingCity: "Indianapolis", shippingState: "IN", shippingPostalCode: "46202", shippingCountry: "US" },
    { id: foreignId, organizationId: otherOrgId, companyName: "Foreign Customer" },
  ]);
  await db.insert(customerContacts).values({ id: formerContact, organizationId, customerId: previousId, firstName: "Former", lastName: "Contact" });
  await db.insert(products).values({ id: productId, organizationId, name: "Synthetic Order item", description: "Test fixture" });
});
afterAll(async () => { await pool.end(); });

async function seedOrder(patch: Partial<typeof orders.$inferInsert> = {}) {
  const [order] = await db.insert(orders).values({
    organizationId, createdByUserId: actorUserId, orderNumber: String(++sequence), customerId: previousId, contactId: formerContact,
    total: "64.00", subtotal: "60.00", tax: "4.00", billToCompany: "Original Customer", billToEmail: "original@example.invalid",
    shipToAddress1: "15 Old Way", shipToEmail: "original@example.invalid", ...patch,
  }).returning();
  return order!;
}
async function seedInvoice(orderId: string, patch: Partial<typeof invoices.$inferInsert> = {}) {
  const [invoice] = await db.insert(invoices).values({
    organizationId, orderId, createdByUserId: actorUserId, invoiceNumber: ++sequence, customerId: previousId,
    total: "64.00", subtotal: "60.00", tax: "4.00", balanceDue: "64.00", totalCents: 6400, subtotalCents: 6000, taxCents: 400, ...patch,
  }).returning();
  return invoice!;
}
async function plan(orderId: string) {
  const target = { ...actor, orderId, customerId: nextId };
  const preview = await previewOrderCustomerTransfer(target);
  return { preview, confirmation: { ...target, reason: "Order was assigned to the wrong account.", review: preview.review,
    confirmed: true as const, requestId: randomUUID() } };
}
async function readOrder(id: string) { return (await db.select().from(orders).where(eq(orders.id, id)))[0]; }
async function readInvoice(id: string) { return (await db.select().from(invoices).where(eq(invoices.id, id)))[0]; }
async function portalRequest(customerId: string) {
  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId));
  const [access] = await db.insert(customerPortalAccess).values({ organizationId, customerId,
    email: customer.email!, status: "ACTIVE", accessRole: "COMPANY_ADMIN" }).returning();
  return { organizationId, portalCustomerId: customerId, portalCustomer: customer, portalAccess: access, user: { id: actorUserId }, body: {} } as unknown as express.Request;
}

test("an Admin transfers a new Order, with a stable retry and no commercial changes", async () => {
  const order = await seedOrder();
  const { confirmation } = await plan(order.id);
  const [first, replay] = await Promise.all([transferOrderCustomer(confirmation), transferOrderCustomer(confirmation)]);
  expect(first).toEqual(replay);
  expect(await readOrder(order.id)).toEqual({ ...order, customerId: nextId, contactId: null, updatedAt: expect.any(String) });
  expect(await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, order.id),
    eq(auditLogs.actionType, "order_customer_transferred")))).toHaveLength(1);
  await expect(transferOrderCustomer({ ...confirmation, reason: "Different request." })).rejects.toThrow("different transfer");
});

test('native transfer requirement, review, apply and order-level hold agree with persisted GO and reject stale or unauthorized approval',async()=>{
  const {staffOperationsFor}=await import('../operations');
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {resolveOrganizationRoleAuthority}=await import('@shared/organizationRoleAuthority');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {saveNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const middleware:express.RequestHandler=(req,res,next)=>{const role=req.header('x-test-role')??'admin';Object.assign(req,{user:{id:actorUserId},organizationId,orgRole:role,actorOrgRole:role});next();};
  registerAssistantExecutionRoutes(app,{isAuthenticated:middleware,tenantContext:middleware});
  await db.insert(userOrganizations).values({organizationId,userId:actorUserId,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:organizationId,isEnabled:true,assistantEnabled:true});
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const who={organizationId,userId:actorUserId,organizationRole:'admin',permissions:[...resolveOrganizationRoleAuthority('admin').grants]};
  const employee={...who,organizationRole:'employee',permissions:[...resolveOrganizationRoleAuthority('employee').grants]};
  const approve=async(args:Record<string,unknown>)=>{const {context,prepare}=await saveNativeGoFixture(app,gateway,who,'orders.transferCustomer',args);const reply=await prepare();expect({status:reply.status,error:reply.body.error}).toEqual({status:201,error:undefined});const {plan,confirmationToken}=reply.body.data;return {go:()=>request(app).post(`/api/assistant/plans/${plan.id}/confirmations`).send({expectedPlanVersion:plan.planVersion,confirmationToken,context})};};
  for(const mode of ['native','go']){
    const order=await seedOrder(),invoice=await seedInvoice(order.id,{lastQbSyncedVersion:1});const path=`/api/orders/${order.id}/customer-transfer`,target={orderId:order.id,customerId:nextId};
    const required=await request(app).post(path+'/requirement').set('x-test-role','employee').send({customerId:nextId}).expect(200);
    expect(required.body.data.reviewRequired).toBe(true);expect(await registry.read('orders.customerTransferRequirement',employee,target)).toEqual(required.body.data);
    const preview=(await request(app).post(path+'/preview').send({customerId:nextId}).expect(200)).body.data;
    expect(await registry.read('orders.previewCustomerTransfer',who,target)).toEqual(preview);
    await expect(registry.read('orders.previewCustomerTransfer',employee,target)).rejects.toMatchObject({status:404});
    const original={...target,requestId:randomUUID(),review:preview.review,reason:'Correct customer assignment',confirmed:true};
    await expect(registry.preview('orders.transferCustomer',employee,original)).rejects.toMatchObject({status:404});
    const native=(args:typeof original)=>{const {orderId:_,...body}=args;return request(app).post(path).send(body);};
    expect(await db.transaction(tx=>registry.preview('orders.transferCustomer',who,original,tx))).toEqual(await registry.preview('orders.transferCustomer',who,original));
    const stale=mode==='go'?await approve(original):null;
    await db.update(invoices).set({invoiceVersion:2}).where(eq(invoices.id,invoice.id));
    if(stale)await stale.go().expect(409);else await native(original).expect(409);
    expect((await readOrder(order.id)).customerId).toBe(previousId);
    const current={...original,review:(await request(app).post(path+'/preview').send({customerId:nextId}).expect(200)).body.data.review};
    const go=mode==='go'?await approve(current):null;
    if(go){await db.update(userOrganizations).set({role:'member'}).where(and(eq(userOrganizations.organizationId,organizationId),eq(userOrganizations.userId,actorUserId)));await go.go().expect(409);expect((await readOrder(order.id)).customerId).toBe(previousId);await db.update(userOrganizations).set({role:'admin'}).where(and(eq(userOrganizations.organizationId,organizationId),eq(userOrganizations.userId,actorUserId)));}
    await db.execute(sql.raw(`CREATE FUNCTION reject_transfer_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action_type='order_customer_transferred' THEN RAISE EXCEPTION 'fixture rollback'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_transfer_receipt BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_transfer_receipt();`));
    try{expect((await(go?go.go():native(current))).status).toBeGreaterThanOrEqual(400);expect((await readInvoice(invoice.id)).customerId).toBe(previousId);expect((await readOrder(order.id)).customerId).toBe(previousId);expect(await db.select().from(auditLogs).where(eq(auditLogs.entityId,invoice.id))).toHaveLength(0);}
    finally{await db.execute(sql.raw('DROP TRIGGER reject_transfer_receipt ON audit_logs; DROP FUNCTION reject_transfer_receipt();'));}
    await(go?go.go():native(current)).expect(200);await(go?go.go():native(current)).expect(200);
    await native(current).expect(200);await native({...current,reason:'Different payload'}).expect(409);
    expect((await readOrder(order.id)).customerId).toBe(nextId);expect(await readInvoice(invoice.id)).toMatchObject({customerId:nextId,invoiceVersion:3,total:invoice.total});
    const records=await db.select().from(auditLogs).where(and(eq(auditLogs.entityId,order.id),eq(auditLogs.actionType,'order_customer_transferred')));expect(records).toHaveLength(1);expect(records[0].newValues).toMatchObject({requestId:current.requestId,reason:current.reason,review:current.review});
    const hold=await request(app).get(`/api/orders/${order.id}/billing-ownership-review`).set('x-test-role','employee').expect(200);expect(hold.body.hold.invoiceId).toBe(invoice.id);expect(await registry.read('orders.billingOwnershipReview',employee,{orderId:order.id})).toEqual(hold.body);
  }
},120000);

test("the reviewed Contact-only correction preserves the entered Order, Invoice, and Contact data", async () => {
  const [contact] = await db.insert(customerContacts).values({
    organizationId, customerId: nextId, firstName: "Billing", lastName: "Contact",
    email: "contact-only@example.invalid", street1: "1 Contact Street",
  }).returning();
  const [contactLink] = await db.insert(customerContactLinks).values({
    organizationId, customerId: nextId, contactId: contact.id, isBilling: true,
  }).returning();
  const [exclusiveQuote] = await db.insert(quotes).values({
    organizationId, contactId: contact.id, quoteNumber: ++sequence, userId: actorUserId,
    customerName: "Billing Contact", billToAddress1: "46 Quote Way", shipToAddress1: "19 Quote Dock",
    carrierAccountNumber: "original quote account", shippingInstructions: "Saved Quote instructions",
  }).returning();
  const order = await seedOrder({
    customerId: null, contactId: contact.id, quoteId: exclusiveQuote.id, poNumber: "  ORIGINAL ORDER PO  ",
    label: "Saved job label", billToName: " Custom billing name ", billToCompany: "Existing Company",
    billToAddress1: "88 Entered Billing St", billToEmail: "custom-billing@example.invalid",
    shippingMethod: "ship", shipToAddress1: "19 Entered Ship To", shipToEmail: "dock@example.invalid",
    shippingAddress: { address1: "7 Legacy Address", city: "Plainfield", state: "IN", zip: "46168" },
    blindShipping: true, blindShippingAddressSource: "custom", blindShippingAddress: { address1: "56 Blind Sender St", postalCode: "46201" },
    carrierAccountNumber: "original order account", shippingInstructions: "  Side door only  ", packingSlipHtml: "<p>Entered slip</p>",
  });
  const now = new Date("2026-10-21T10:00:00.000Z");
  const invoice = await seedInvoice(order.id, {
    customerId: null, contactId: contact.id, status: "billed", displayNumber: `${order.orderNumber}-1`, invoiceVersion: 4,
    accountingApprovedVersion: 4, accountingApprovedByUserId: actorUserId, accountingApprovedAt: now,
    lastSentVersion: 4, lastSentAt: now, lastSentVia: "email", customerReleasedAt: now,
    customerPoNumber: "  ORIGINAL INVOICE PO  ", terms: "custom", customTerms: "Entered terms", termsStartedAt: now,
    dueDate: new Date("2026-12-21T10:00:00.000Z"), notesPublic: "  Saved public note  ", notesInternal: "Saved accounting details",
  });
  const [invoiceLine] = await db.insert(invoiceLineItems).values({
    invoiceId: invoice.id, productId, quantity: 2, description: "Synthetic custom line", unitPrice: "30", totalPrice: "60",
    unitPriceCents: 3000, lineTotalCents: 6000, specsJson: { savedOption: "unaltered" },
  }).returning();
  const [delivery] = await db.insert(invoiceEmailLogs).values({
    organizationId, invoiceId: invoice.id, recipientEmail: contact.email!, type: "invoice_send", messageId: "contact-only-delivery", sentAt: now,
  }).returning();
  const sibling = await seedOrder({ customerId: null, contactId: contact.id, poNumber: "OTHER ORDER" });
  const siblingInvoice = await seedInvoice(sibling.id, { customerId: null, contactId: contact.id, customerPoNumber: "OTHER INVOICE" });
  const destinationBefore = (await db.select().from(customers).where(eq(customers.id, nextId)))[0];
  const persistedOrderDetails = async () => (await db.select({
    value: sql<string>`(to_jsonb(${orders}) - array['customer_id', 'contact_id', 'updated_at'])::text`,
  }).from(orders).where(eq(orders.id, order.id)))[0].value;
  const before = await persistedOrderDetails();
  const path = `/api/orders/${order.id}/customer-transfer`;
  const requirement = await request(app).post(path + "/requirement").send({ customerId: nextId }).expect(200);
  expect(requirement.body.data).toEqual({ reviewRequired: true, reason: expect.stringContaining("already been sent") });
  expect(await readOrder(order.id)).toEqual(order);
  expect(await readInvoice(invoice.id)).toEqual(invoice);
  const preview = await request(app).post(path + "/preview").send({ customerId: nextId }).expect(200);
  expect(preview.body.data).toMatchObject({
    currentCustomer: { id: null, name: "Billing Contact" }, blockers: [],
    invoices: [expect.objectContaining({ id: invoice.id, number: invoice.displayNumber, reapprove: true, resend: true })],
  });
  await request(app).post(path).send({
    confirmed: true, customerId: nextId, reason: "Correct the Contact-only billing owner.",
    requestId: randomUUID(), review: preview.body.data.review,
  }).expect(200);
  expect(await readOrder(order.id)).toMatchObject({ customerId: nextId, contactId: null });
  expect(await persistedOrderDetails()).toBe(before);
  expect(await readInvoice(invoice.id)).toEqual({
    ...invoice, customerId: nextId, contactId: null, invoiceVersion: 5, modifiedAfterBilling: true,
    accountingApprovedAt: null, accountingApprovedByUserId: null, accountingApprovalRevokedAt: expect.any(Date),
    updatedAt: expect.any(Date), accountingUpdatedAt: expect.any(Date),
  });
  expect((await db.select().from(invoiceLineItems).where(eq(invoiceLineItems.id, invoiceLine.id)))[0]).toEqual(invoiceLine);
  expect((await db.select().from(invoiceEmailLogs).where(eq(invoiceEmailLogs.invoiceId, invoice.id)))).toEqual([delivery]);
  expect((await db.select().from(customerContacts).where(eq(customerContacts.id, contact.id)))[0]).toEqual(contact);
  expect((await db.select().from(customerContactLinks).where(eq(customerContactLinks.id, contactLink.id)))[0]).toEqual(contactLink);
  expect((await db.select().from(customers).where(eq(customers.id, nextId)))[0]).toEqual(destinationBefore);
  expect(await readOrder(sibling.id)).toEqual(sibling);
  expect(await readInvoice(siblingInvoice.id)).toEqual(siblingInvoice);
  expect((await db.select().from(quotes).where(eq(quotes.id, exclusiveQuote.id)))[0]).toEqual({
    ...exclusiveQuote, customerId: nextId, contactId: null, customerName: destinationBefore.companyName,
    revision: exclusiveQuote.revision + 1, updatedAt: expect.any(Date),
  });
});

test("versions all current Invoices, preserves the sent document evidence, retires access and transfers portal visibility", async () => {
  const now = new Date();
  const order = await seedOrder({ state: "production_complete", status: "production_complete" });
  const draftInvoice = await seedInvoice(order.id);
  const invoice = await seedInvoice(order.id, { status: "billed", invoiceVersion: 4, accountingApprovedAt: now,
    accountingApprovedVersion: 4, lastSentVersion: 4, lastSentAt: now, termsStartedAt: now, customerReleasedAt: now });
  const voidInvoice = await seedInvoice(order.id, { status: "void" });
  const [receipt] = await db.insert(invoiceEmailLogs).values({ organizationId, invoiceId: invoice.id,
    recipientEmail: "original@example.invalid", type: "invoice_send", messageId: "synthetic-message", sentAt: now }).returning();
  const [campaign] = await db.insert(invoiceEmailCampaigns).values({ organizationId, idempotencyKey: randomUUID(),
    requestedInvoiceIds: [invoice.id], selectedInvoiceCount: 1 }).returning();
  const [queued] = await db.insert(invoiceEmailDeliveryJobs).values({ organizationId, campaignId: campaign.id,
    invoiceId: invoice.id, invoiceVersion: 4, recipientEmail: "original@example.invalid", recipientKey: "original@example.invalid",
    idempotencyKey: randomUUID() }).returning();
  const statements = await db.insert(customerStatementSnapshots).values([
    { organizationId, customerId: previousId, statementDate: "2026-10-21", idempotencyKey: randomUUID(), payload: { openItems: [{ invoiceId: invoice.id }] } },
    { organizationId, customerId: previousId, statementDate: "2026-10-21", idempotencyKey: randomUUID(), payload: { openItems: [{ invoiceId: randomUUID() }] } },
  ]).returning();
  const statementJobs = await db.insert(invoiceEmailDeliveryJobs).values(statements.map(snapshot => ({
    organizationId, campaignId: campaign.id, deliveryType: "customer_statement", customerStatementSnapshotId: snapshot.id,
    invoiceVersion: 1, recipientEmail: "original@example.invalid", recipientKey: "original@example.invalid", idempotencyKey: randomUUID(),
  }))).returning();
  const token = randomUUID();
  await db.insert(invoiceGuestPaymentTokens).values({ organizationId, invoiceId: invoice.id, tokenHash: sha256Hex(token),
    expiresAt: new Date(now.getTime() + 3600000) });
  const [line] = await db.insert(orderLineItems).values({ orderId: order.id, productId, quantity: 2,
    description: "Synthetic item", unitPrice: "30", totalPrice: "60" }).returning();
  const [job] = await db.insert(productionJobs).values({ organizationId, orderId: order.id, lineItemId: line.id,
    stationKey: "roll", status: "done" }).returning();
  const [attachment] = await db.insert(orderAttachments).values({ orderId: order.id, orderLineItemId: line.id,
    fileName: "proof.pdf", fileUrl: "https://fixture.invalid/proof.pdf", originalFilename: "proof.pdf" }).returning();
  const [proof] = await db.insert(lineItemProofVersions).values({ organizationId, orderId: order.id, lineItemId: line.id,
    proofFileId: attachment.id, versionNumber: 1, createdByUserId: actorUserId, sentToEmail: "original@example.invalid" }).returning();
  const [approval] = await db.insert(lineItemProofApprovals).values({ organizationId, orderId: order.id, lineItemId: line.id,
    proofVersionId: proof.id, decision: "approved", responderEmail: "original@example.invalid" }).returning();
  const [proofToken] = await db.insert(proofAccessTokens).values({ organizationId, lineItemId: line.id, proofVersionId: proof.id,
    token: sha256Hex(randomUUID()), expiresAt: new Date(now.getTime() + 3600000), createdBy: actorUserId }).returning();
  const [draft] = await db.insert(shipments).values({ organizationId, orderId: order.id, primaryOrderId: order.id }).returning();
  const [shipped] = await db.insert(shipments).values({ organizationId, orderId: order.id, primaryOrderId: order.id,
    status: "SHIPPED", trackingNumber: "SYNTHETIC-TRACKING" }).returning();
  const [ticket] = await db.insert(pickupTickets).values({ organizationId, orderId: order.id,
    contactName: "Original Customer", contactEmail: "original@example.invalid" }).returning();
  const originalPortal = await portalRequest(previousId), correctedPortal = await portalRequest(nextId);
  expect(await getPortalOrder(originalPortal, order.id)).toMatchObject({ id: order.id });
  expect(await getPortalInvoice(originalPortal, invoice.id)).toMatchObject({ id: invoice.id });
  expect(await getGuestInvoice(token)).toMatchObject({ invoiceId: invoice.id });
  const { preview, confirmation } = await plan(order.id);
  expect(preview.blockers).toEqual([]);
  expect(preview.invoices).toEqual(expect.arrayContaining([expect.objectContaining({ id: invoice.id, reapprove: true, resend: true })]));
  await transferOrderCustomer(confirmation);
  expect(await readInvoice(draftInvoice.id)).toMatchObject({ invoiceVersion: 2, status: "draft", customerId: nextId });
  expect(await readInvoice(invoice.id)).toMatchObject({
    customerId: nextId, invoiceVersion: 5, totalCents: 6400, accountingApprovedAt: null, lastSentAt: invoice.lastSentAt, lastSentVersion: 4,
  });
  expect(await readInvoice(voidInvoice.id)).toEqual(voidInvoice);
  expect((await db.select().from(invoiceEmailLogs).where(eq(invoiceEmailLogs.id, receipt.id)))[0]).toEqual(receipt);
  expect((await db.select().from(invoiceEmailDeliveryJobs).where(eq(invoiceEmailDeliveryJobs.id, queued.id)))[0].status).toBe("canceled");
  expect((await db.select().from(invoiceEmailDeliveryJobs).where(eq(invoiceEmailDeliveryJobs.id, statementJobs[0].id)))[0].status).toBe("canceled");
  expect((await db.select().from(invoiceEmailDeliveryJobs).where(eq(invoiceEmailDeliveryJobs.id, statementJobs[1].id)))[0].status).toBe("queued");
  const [frozen] = await db.select().from(customerStatementSnapshots).where(eq(customerStatementSnapshots.id, statements[0].id));
  expect(frozen).toEqual(statements[0]);
  expect(await getGuestInvoice(token)).toBeNull();
  expect(await getPortalOrder(originalPortal, order.id)).toBeNull();
  expect(await getPortalInvoice(originalPortal, invoice.id)).toBeNull();
  expect(await getPortalOrder(correctedPortal, order.id)).toMatchObject({ id: order.id });
  expect(await getPortalInvoice(correctedPortal, invoice.id)).toMatchObject({ id: invoice.id });
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id, job.id)))[0]).toEqual(job);
  expect((await db.select().from(lineItemProofApprovals).where(eq(lineItemProofApprovals.id, approval.id)))[0]).toEqual(approval);
  expect((await db.select().from(proofAccessTokens).where(eq(proofAccessTokens.id, proofToken.id)))[0].revokedAt).not.toBeNull();
  expect((await db.select().from(shipments).where(eq(shipments.id, shipped.id)))[0]).toEqual(shipped);
  expect((await db.select().from(shipments).where(eq(shipments.id, draft.id)))[0]).toEqual(draft);
  expect((await db.select().from(pickupTickets).where(eq(pickupTickets.id, ticket.id)))[0]).toEqual(ticket);
});

test("an exclusive converted Quote transfers while a shared Quote and its sibling Order keep their owner", async () => {
  async function quote() {
    const [record] = await db.insert(quotes).values({ organizationId, customerId: previousId, quoteNumber: ++sequence, userId: actorUserId }).returning();
    return record;
  }
  const exclusive = await quote(), shared = await quote();
  const one = await seedOrder({ quoteId: exclusive.id }), two = await seedOrder({ quoteId: shared.id });
  const sibling = await seedOrder({ quoteId: shared.id });
  const [sharedFollowUp, exclusiveFollowUp] = await db.insert(portalFollowUpItems).values([
    {
      organizationId, idempotencyKey: randomUUID(), eventType: "QUOTE_APPROVED", customerId: previousId,
      entityType: "quote", entityId: shared.id, relatedOrderId: two.id, relatedQuoteId: shared.id, title: "Shared Quote approved",
    },
    {
      organizationId, idempotencyKey: randomUUID(), eventType: "QUOTE_APPROVED", customerId: previousId,
      entityType: "quote", entityId: exclusive.id, relatedOrderId: one.id, relatedQuoteId: exclusive.id, title: "Exclusive Quote approved",
    },
  ]).returning();
  await transferOrderCustomer((await plan(one.id)).confirmation);
  expect((await db.select().from(portalFollowUpItems).where(eq(portalFollowUpItems.id, exclusiveFollowUp.id)))[0].customerId).toBe(nextId);
  await transferOrderCustomer((await plan(two.id)).confirmation);
  expect((await db.select().from(quotes).where(eq(quotes.id, exclusive.id)))[0].customerId).toBe(nextId);
  expect((await db.select().from(quotes).where(eq(quotes.id, shared.id)))[0]).toEqual(shared);
  expect(await readOrder(sibling.id)).toEqual(sibling);
  expect((await db.select().from(portalFollowUpItems).where(eq(portalFollowUpItems.id, sharedFollowUp.id)))[0]).toEqual(sharedFollowUp);
});

test("QuickBooks-synced unpaid Invoice preserves the provider reference and records a durable review", async () => {
  const order = await seedOrder();
  const invoice = await seedInvoice(order.id, { status: "billed", qbInvoiceId: "synthetic-qb-id", qbSyncStatus: "synced",
    syncStatus: "synced", lastQbSyncedVersion: 1, lastSentVersion: 1 });
  await transferOrderCustomer((await plan(order.id)).confirmation);
  expect(await readInvoice(invoice.id)).toMatchObject({ qbInvoiceId: "synthetic-qb-id", lastQbSyncedVersion: 1,
    invoiceVersion: 2, qbSyncStatus: "needs_resync", syncStatus: "skipped", customerId: nextId });
  expect(await getBillingOwnershipReview(organizationId, invoice.id)).toMatchObject({ invoiceId: invoice.id });
});

test("partially paid Invoices require the native correction, and a verified manual void stays in history", async () => {
  const order = await seedOrder();
  const invoice = await seedInvoice(order.id, { status: "partially_paid", amountPaid: "4.00", balanceDue: "60.00" });
  const [payment] = await db.insert(payments).values({ organizationId, invoiceId: invoice.id, amount: "4.00",
    amountCents: 400, paidAt: new Date(), status: "succeeded" }).returning();
  const { preview, confirmation } = await plan(order.id);
  expect(preview.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("payment or settlement"), href: `/invoices/${invoice.id}` })]));
  await expect(transferOrderCustomer(confirmation)).rejects.toThrow("payment or settlement");
  expect(await readOrder(order.id)).toEqual(order);
  await voidManualPaymentCanonical({ organizationId, invoiceId: invoice.id, paymentId: payment.id, userId: actorUserId });
  const [voided] = await db.select().from(payments).where(eq(payments.id, payment.id));
  const reviewed = await plan(order.id);
  expect(reviewed.preview.blockers).toEqual([]);
  await transferOrderCustomer(reviewed.confirmation);
  expect((await db.select().from(payments).where(eq(payments.id, payment.id)))[0]).toEqual(voided);
});

test("credit allocations are reversed on their existing Customer ledger before transfer", async () => {
  const order = await seedOrder();
  const invoice = await seedInvoice(order.id, { status: "billed" });
  const credit = await issueCustomerCredit({ organizationId, customerId: previousId, actorUserId, amountCents: 400,
    idempotencyKey: randomUUID(), sourceInvoiceId: invoice.id, reason: "Synthetic account credit" });
  await applyCustomerCredit({ organizationId, customerId: previousId, actorUserId, amountCents: 400,
    invoiceIds: [invoice.id], idempotencyKey: randomUUID(), allocationMode: "oldest_first", appliedAt: new Date() });
  const attempt = await plan(order.id);
  expect(attempt.preview.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("account credit") })]));
  await expect(transferOrderCustomer(attempt.confirmation)).rejects.toThrow("account credit");
  const [application] = await db.select().from(customerAccountCreditApplications).where(eq(customerAccountCreditApplications.invoiceId, invoice.id));
  await reverseCustomerCreditApplication({ organizationId, customerId: previousId, actorUserId, applicationId: application.id, reason: "Undo incorrect account application." });
  await reverseCustomerCredit({ organizationId, customerId: previousId, actorUserId, creditId: credit.credit.id,
    reason: "Retire incorrect source credit." });
  await transferOrderCustomer((await plan(order.id)).confirmation);
  expect((await db.select().from(customerAccountCredits).where(eq(customerAccountCredits.id, credit.credit.id)))[0])
    .toMatchObject({ customerId: previousId, sourceInvoiceId: invoice.id, status: "reversed" });
  expect((await db.select().from(customerAccountCreditApplications).where(eq(customerAccountCreditApplications.id, application.id)))[0])
    .toMatchObject({ customerId: previousId, invoiceId: invoice.id, status: "reversed" });
});

test("a pending processor refund is held for accounting without modifying its evidence", async () => {
  const order = await seedOrder();
  const invoice = await seedInvoice(order.id, { status: "billed" });
  const [payment] = await db.insert(payments).values({ organizationId, invoiceId: invoice.id, amount: "4.00",
    amountCents: 400, provider: "stripe", status: "succeeded", stripePaymentIntentId: "pi_refund_fixture" }).returning();
  const [refund] = await db.insert(stripeRefundRequests).values({ organizationId, invoiceId: invoice.id, paymentId: payment.id,
    stripeAccountId: "acct_fixture", stripePaymentIntentId: "pi_refund_fixture", amountCents: 400, idempotencyKey: randomUUID(),
    status: "submitted" }).returning();
  const attempt = await plan(order.id);
  expect(attempt.preview.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("refund") })]));
  await expect(transferOrderCustomer(attempt.confirmation)).rejects.toThrow();
  expect((await db.select().from(stripeRefundRequests).where(eq(stripeRefundRequests.id, refund.id)))[0]).toEqual(refund);
  expect(await readInvoice(invoice.id)).toEqual(invoice);
});

test("an employee or a foreign Customer cannot preview or apply a transfer", async () => {
  const order = await seedOrder();
  const path = `/api/orders/${order.id}/customer-transfer`;
  expect((await request(app).post(path + "/preview").set("x-test-role", "employee").send({ customerId: nextId })).status).toBe(403);
  expect((await request(app).post(path + "/preview").send({ customerId: foreignId })).status).toBe(404);
  const { confirmation } = await plan(order.id);
  const body = { confirmed: true, customerId: nextId, reason: confirmation.reason, requestId: confirmation.requestId, review: confirmation.review };
  expect((await request(app).post(path).set("x-test-role", "employee").send(body)).status).toBe(403);
  expect((await request(app).post(path).send({ ...body, organizationId: otherOrgId })).status).toBe(400);
  expect(await readOrder(order.id)).toEqual(order);
});

test("a linked invoice edit invalidates the review and an error during audit rolls back every write", async () => {
  const order = await seedOrder({ customerId: null, poNumber: "ROLLBACK ORDER PO" });
  const invoice = await seedInvoice(order.id, { customerId: null, contactId: formerContact, customerPoNumber: "ROLLBACK INVOICE PO" });
  const original = await plan(order.id);
  await db.update(invoices).set({ invoiceVersion: 2 }).where(eq(invoices.id, invoice.id));
  await expect(transferOrderCustomer(original.confirmation)).rejects.toMatchObject({ code: ORDER_CUSTOMER_TRANSFER_STALE });
  const reviewed = await plan(order.id);
  await db.execute(sql.raw(`
    CREATE FUNCTION reject_synthetic_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.action_type = 'order_customer_transferred' THEN RAISE EXCEPTION 'Synthetic audit write failure'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER reject_synthetic_transfer BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_synthetic_transfer();
  `));
  try {
    await expect(transferOrderCustomer(reviewed.confirmation)).rejects.toThrow();
    expect(await readOrder(order.id)).toEqual(order);
    expect(await readInvoice(invoice.id)).toEqual({ ...invoice, invoiceVersion: 2 });
    expect(await db.select().from(auditLogs).where(eq(auditLogs.entityId, invoice.id))).toEqual([]);
  } finally {
    await db.execute(sql.raw("DROP TRIGGER reject_synthetic_transfer ON audit_logs; DROP FUNCTION reject_synthetic_transfer();"));
  }
  await transferOrderCustomer(reviewed.confirmation);
});

test("a combined draft shipment must be disassociated through Fulfillment before moving ownership", async () => {
  const order = await seedOrder(), sibling = await seedOrder();
  const [draft] = await db.insert(shipments).values({ organizationId, scope: "MULTI_ORDER", primaryOrderId: order.id }).returning();
  await db.insert(shipmentOrders).values([{ organizationId, orderId: order.id, shipmentId: draft.id },
    { organizationId, orderId: sibling.id, shipmentId: draft.id }]);
  const reviewed = await plan(order.id);
  expect(reviewed.preview.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("combined draft shipment") })]));
  await expect(transferOrderCustomer(reviewed.confirmation)).rejects.toThrow("combined draft shipment");
  expect(await readOrder(order.id)).toEqual(order);
  expect(await readOrder(sibling.id)).toEqual(sibling);
});

test("a reminder prepared for the former Customer cannot dispatch after the transfer commits", async () => {
  const order = await seedOrder({ contactId: null });
  const invoice = await seedInvoice(order.id, { status: "billed", invoiceVersion: 4 });
  const { confirmation } = await plan(order.id);
  const recipients: unknown[] = [];
  const result = await sendManualInvoiceReminder({
    invoiceId: invoice.id, organizationId, userId: actorUserId, userName: "Synthetic Admin",
    deps: {
      generatePdf: async () => {
        await transferOrderCustomer(confirmation);
        return new Uint8Array();
      },
      sendEmail: async (_organizationId, options) => {
        recipients.push(options.to);
        return "synthetic-reminder";
      },
      getEmailConfig: async () => null,
      writeEmailLog: async () => { throw new Error("Synthetic log transport deliberately disabled."); },
    },
  });
  expect(result).toMatchObject({ success: false, message: expect.stringContaining("Invoice billing changed") });
  expect(recipients).toEqual([]);
  expect(await readInvoice(invoice.id)).toMatchObject({ customerId: nextId, invoiceVersion: 5 });
});

test("a corrected Invoice is excluded from reminder sends until its corrected version is marked sent", async () => {
  const order = await seedOrder({ customerId: null });
  const invoice = await seedInvoice(order.id, {
    customerId: null, contactId: formerContact, status: "billed", invoiceVersion: 4, lastSentVersion: 4, lastSentAt: new Date(),
  });
  await transferOrderCustomer((await plan(order.id)).confirmation);
  const recipients: unknown[] = [];
  const sendReminder = () => sendManualInvoiceReminder({
    invoiceId: invoice.id, organizationId, userId: actorUserId, userName: "Synthetic Admin",
    deps: {
      generatePdf: async () => new Uint8Array(),
      sendEmail: async (_organizationId, options) => {
        recipients.push(options.to);
        return "synthetic-corrected-reminder";
      },
      getEmailConfig: async () => null,
      writeEmailLog: async () => { throw new Error("Synthetic log transport deliberately disabled."); },
    },
  });
  expect(await sendReminder()).toMatchObject({ success: false, message: "Send the corrected Invoice before sending a payment reminder." });
  expect(recipients).toEqual([]);
  await markInvoiceSentCanonical({ organizationId, invoiceId: invoice.id, userId: actorUserId });
  expect(await sendReminder()).toMatchObject({ success: true });
  expect(recipients).toEqual(["correct@example.invalid"]);
});

test("Customer-to-Customer saves use the read-only requirement and keep the direct path for an untouched Invoice", async () => {
  const order = await seedOrder({ contactId: null, poNumber: "KEEP PO" });
  await db.insert(orderLineItems).values({
    orderId: order.id, productId, description: "Synthetic billable line", quantity: 1, unitPrice: "60.00", totalPrice: "60.00",
  });
  const invoice = await seedInvoice(order.id, { status: "draft" });
  const path = `/api/orders/${order.id}/customer-transfer/requirement`;
  const direct = await request(app).post(path).send({ customerId: nextId }).expect(200);
  expect(direct.body.data).toEqual({ reviewRequired: false });
  expect(await readOrder(order.id)).toEqual(order);
  expect(await readInvoice(invoice.id)).toEqual(invoice);

  await canonicalOrderOperations.updateEditableHeader({
    ...actor, orderId: order.id, allowNonNew: true, changes: { customerId: nextId, contactId: null, label: "Normal Save" },
  });
  expect(await readOrder(order.id)).toMatchObject({ customerId: nextId, poNumber: "KEEP PO", label: "Normal Save" });
  expect(await readInvoice(invoice.id)).toMatchObject({ customerId: nextId });

  await db.update(invoices).set({ accountingApprovedAt: new Date() }).where(eq(invoices.id, invoice.id));
  const checked = await request(app).post(path).send({ customerId: previousId }).expect(200);
  expect(checked.body.data).toEqual({ reviewRequired: true, reason: expect.stringContaining("approval checkpoint") });
  await expect(canonicalOrderOperations.updateEditableHeader({
    ...actor, orderId: order.id, allowNonNew: true, changes: { customerId: previousId, contactId: null, poNumber: "DO NOT SAVE" },
  })).rejects.toMatchObject({ code: "ORDER_INVOICE_CUSTOMER_REVIEW_REQUIRED" });
  expect(await readOrder(order.id)).toMatchObject({ customerId: nextId, poNumber: "KEEP PO" });
  await request(app).post(path).send({ customerId: foreignId }).expect(400);
});

test("a regular Contact edit keeps the Customer on multiple correctly owned Invoices", async () => {
  const order = await seedOrder({ contactId: null });
  const first = await seedInvoice(order.id, { status: "billed", lastSentVersion: 1, lastSentAt: new Date() });
  const second = await seedInvoice(order.id, { status: "draft" });
  const same = await request(app).post(`/api/orders/${order.id}/customer-transfer/requirement`)
    .send({ customerId: previousId }).expect(200);
  expect(same.body.data).toEqual({ reviewRequired: false });
  await canonicalOrderOperations.updateEditableHeader({
    ...actor, orderId: order.id, allowNonNew: true, changes: { contactId: formerContact },
  });
  expect(await readOrder(order.id)).toMatchObject({ customerId: previousId, contactId: formerContact });
  expect(await readInvoice(first.id)).toEqual(first);
  expect(await readInvoice(second.id)).toEqual(second);
});
