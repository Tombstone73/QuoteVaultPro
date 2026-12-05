import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import express from "express";
import request from "supertest";
import { auditLogs, invoices, stripePaymentAttempts, userOrganizations } from "@shared/schema";

const customer = { id: "customer", organizationId: "org", companyName: "Fixture Customer" };
const releasedInvoice = {
  id: "invoice", organizationId: "org", customerId: customer.id, invoiceNumber: 20001,
  status: "billed", totalCents: 25000, currency: "USD", invoiceVersion: 2,
  customerReleasedAt: new Date("2026-01-01T00:00:00Z"),
};
let invoice = { ...releasedInvoice };
const membership = { userId: 'staff', organizationId: customer.organizationId, role: 'admin', isActive: true };
const browserBody = () => ({ review: { customerId: invoice.customerId, currency: invoice.currency, amountCents: invoice.totalCents }, checkoutKey: 'fixture-checkout', restartCheckout: false });
const staffCheckout = () => request(staffApp).post(staffUrl).set('x-organization-id', membership.organizationId).send(browserBody());

// Both routes load the same synthetic invoice. The empty payment and claim
// rows model an invoice with no existing settlement or processor attempt.
const select = jest.fn((fields?: Record<string, unknown>) => ({
  from(table: unknown) {
    const rows = table === userOrganizations ? (membership.isActive ? [fields && 'orgRole' in fields
      ? {role:'employee',accountType:'INTERNAL_USER',orgRole:membership.role}
      : {role:membership.role,deleteState:'active',isArchived:false}] : []) : table !== invoices ? [] : [
      fields && "invoice" in fields ? { invoice, customer }
        : { ...invoice, storedCustomerId: customer.id, billingCustomerId: customer.id },
    ];
    const query = {
      leftJoin: () => query,
      innerJoin: () => query,
      where: () => query,
      groupBy: () => query,
      orderBy: () => query,
      for: () => query,
      limit: async () => rows,
      then: (resolve: (result: typeof rows) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return query;
  },
}));
const insert = jest.fn((_table: unknown) => ({ values: async () => undefined }));
const reserve = jest.fn((row: Record<string, unknown>) => ({ onConflictDoNothing: () => ({returning: async () => [row]}) }));
const tx = {select, execute: jest.fn(async () => ({rows:[]})), insert: (table:unknown) => {
  expect(table).toBe(stripePaymentAttempts); return {values:reserve};
}};
const transaction = jest.fn(async (work:(store:typeof tx)=>Promise<unknown>)=>work(tx));
const update = jest.fn((table:unknown)=>{expect(table).toBe(stripePaymentAttempts); return {set:()=>({where:async()=>undefined})};});
const getStripeClient = jest.fn(() => ({paymentIntents:{create:async (params:object)=>({...params,
  id:'pi_fixture',client_secret:'fixture-secret',status:'requires_payment_method'})}}));
const runtime = jest.fn(async () => ({ ok: true, data: { connectedAccountId: "acct_fixture" } }));
const staffUrl = "/api/invoices/invoice/payments/stripe/create-intent";
const portalInvoiceUrl = "/api/portal/invoices/invoice";
const portalUrl = `${portalInvoiceUrl}/payments/stripe/create-intent`;
let staffApp: express.Express;
let portalApp: express.Express;
let portalRole: "BILLING" | "VIEWER";

beforeAll(async () => {
  jest.unstable_mockModule("../db", () => ({
    db: { select, insert, transaction, update },
    hasQuoteAttachmentPagesTable: () => true,
    hasPageCountStatusColumn: () => true,
  }));
  jest.unstable_mockModule("../lib/stripe", () => ({
    getStripeClient,
    assertStripeServerConfig: jest.fn(),
    getStripeWebhookSecret: jest.fn(),
  }));
  jest.unstable_mockModule("../services/stripeRuntimeConfig.service", () => ({
    prepareStripeRuntimeConfig: jest.fn(),
    resolveStripeRuntimeConfig: runtime,
  }));

  const { registerMvpInvoicingRoutes } = await import("../routes/mvpInvoicing.routes");
  const { registerPortalRoutes } = await import("../routes/portal.routes");
  const tenantContext: express.RequestHandler = (req, _res, next) => {
    req.organizationId = customer.organizationId;
    next();
  };
  const { existingTenantContext } = await import('../tenantContext');
  staffApp = express(); staffApp.use(express.json());
  await registerMvpInvoicingRoutes(staffApp, {
    tenantContext: existingTenantContext,
    isAuthenticated: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      req.user = { id: membership.userId, role: "employee" };
      next();
    },
  });
  portalApp = express(); portalApp.use(express.json());
  registerPortalRoutes(portalApp, {
    tenantContext,
    isAuthenticated: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      req.user = { id: "portal-user" };
      next();
    },
    portalContext: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
      Object.assign(req, {
        organizationId: customer.organizationId, portalCustomerId: customer.id, portalCustomer: customer,
        portalAccess: {
          organizationId: customer.organizationId, customerId: customer.id, userId: "portal-user",
          status: "ACTIVE", accessRole: portalRole,
        },
      });
      next();
    },
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  invoice = { ...releasedInvoice };
  portalRole = "BILLING";
  membership.role = 'admin'; membership.isActive = true;
});

describe("V1 payment eligibility parity", () => {
  test.each([
    { status: "void", totalCents: 25000, reason: "Void invoices cannot accept payment." },
    { status: "billed", totalCents: 0, reason: "Invoice is already paid." },
  ])("staff and portal refuse checkout for $status with $totalCents cents", async ({ status, totalCents, reason }) => {
    invoice = { ...invoice, status, totalCents };
    const detail = await request(portalApp).get(portalInvoiceUrl).expect(200);
    expect(detail.body.data.paymentEligibility).toEqual({ payable: false, blockedReason: reason });
    const staff = await staffCheckout().expect(409);
    expect(staff.body).toEqual({ success: false, error: 'Review the current payer, amount and currency before opening checkout.' });
    const portal = await request(portalApp).post(portalUrl).send(browserBody()).expect(409);
    expect(portal.body).toEqual({ success: false, message: reason });
    expect(reserve).not.toHaveBeenCalled();
    expect(getStripeClient).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  test.each(['staff','portal'])("a paid label with a remaining balance lets %s open checkout", async channel => {
    invoice = { ...invoice, status: "paid" };
    const detail = await request(portalApp).get(portalInvoiceUrl).expect(200);
    expect(detail.body.data.paymentEligibility).toMatchObject({ payable: true });
    const session = await request(portalApp).get("/api/portal/me").expect(200);
    expect(session.body.data.permissions.canPayInvoices).toBe(true);

    const post=channel==='staff'?staffCheckout():request(portalApp).post(portalUrl).send(browserBody());
    const checkout=await post.expect(200);
    expect(checkout.body).toMatchObject({success:true,data:{clientSecret:'fixture-secret',paymentId:null}});
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(tx.execute).toHaveBeenCalledTimes(1);
    expect(reserve.mock.calls).toEqual([[expect.objectContaining({channel,organizationId:customer.organizationId,invoiceId:invoice.id,amountCents:25000,status:'reserved'})]]);
    expect(insert.mock.calls).toEqual([[auditLogs]]);
  });

  test('an inactive membership or non-admin org role cannot start a staff checkout', async () => {
    membership.isActive = false;
    await staffCheckout().expect(403);
    membership.isActive = true; membership.role = 'member';
    await staffCheckout().expect(404);
    expect(runtime).not.toHaveBeenCalled(); expect(reserve).not.toHaveBeenCalled();
  });

  test("a portal viewer can read the invoice but cannot initiate a payment", async () => {
    portalRole = "VIEWER";
    const session = await request(portalApp).get("/api/portal/me").expect(200);
    expect(session.body.data.permissions.canPayInvoices).toBe(false);
    const detail = await request(portalApp).get(portalInvoiceUrl).expect(200);
    expect(detail.body.data.paymentEligibility).toMatchObject({ payable: false, reasonCode: "CUSTOMER_ACCESS_DENIED" });

    select.mockClear();
    const checkout = await request(portalApp).post(portalUrl).expect(403);
    expect(checkout.body).toMatchObject({ success: false, message: expect.stringContaining("does not permit") });
    expect(select).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(getStripeClient).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });
});
