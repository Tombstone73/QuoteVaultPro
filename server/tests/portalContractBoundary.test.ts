import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { getPortalScope } from "../services/portal.service";

const repoRoot = process.cwd();

function read(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

const parsed = new Map<string, ts.SourceFile>();
function sourceForFunction(source: string, name: string): string {
  const file = parsed.get(source) ?? ts.createSourceFile('portal.ts', source, ts.ScriptTarget.Latest);
  parsed.set(source, file);
  const fn = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!fn) throw new Error(`Missing function ${name}`);
  return fn.getText(file);
}

const sourceForExport = sourceForFunction;

function portalRequest(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: "portal_user_1" },
    organizationId: "org_1",
    portalCustomerId: "customer_1",
    portalCustomer: {
      id: "customer_1",
      organizationId: "org_1",
      companyName: "Acme Print",
    },
    ...overrides,
  } as any;
}

describe("customer portal contract boundary", () => {
  test("derives portal authority from the authenticated user, organization, and matching customer context", () => {
    expect(getPortalScope(portalRequest())).toMatchObject({
      userId: "portal_user_1",
      organizationId: "org_1",
      customerId: "customer_1",
    });

    expect(() => getPortalScope(portalRequest({ user: undefined }))).toThrow("Portal customer scope is required");
    expect(() => getPortalScope(portalRequest({ organizationId: undefined }))).toThrow("Portal customer scope is required");
    expect(() => getPortalScope(portalRequest({ portalCustomerId: "customer_2" }))).toThrow("Portal customer scope is required");
    expect(() => getPortalScope(portalRequest({ portalCustomer: { id: "customer_1", organizationId: "org_2" } }))).toThrow(
      "Portal customer scope is required",
    );
  });

  test("all customer portal routes use the authenticated portal middleware boundary", () => {
    const routes = read("server/routes/portal.routes.ts");
    const customerRouteLines = routes
      .split("\n")
      .filter((line) => line.trimStart().startsWith("app.") && line.includes('"/api/portal/'))
      .filter((line) => !line.includes('"/api/portal/debug/'));

    expect(customerRouteLines.length).toBeGreaterThan(20);
    for (const line of customerRouteLines) {
      expect(line.includes("...portalMiddlewares") || line.includes("...portalPaymentMiddlewares") || line.includes("...portalPricingPreviewMiddlewares")).toBe(true);
    }
    const mount = sourceForFunction(routes, 'registerPortalRoutes');
    expect(mount).toMatch(/const portalMiddlewares = \[isAuthenticated, portalContext, denyStaffPreviewMutations,[^\]]*isStaffPortalPreviewReadMethod\(req.method\) \? next\(\) : portalMutationLimiter\(req, res, next\)\]/);
    expect(mount).toContain("const portalPricingPreviewMiddlewares = [isAuthenticated, portalContext, portalPricingLimiter]");
    expect(routes).toContain('app.post("/api/portal/products/:id/price", ...portalPricingPreviewMiddlewares, portalPostById("id", previewPortalStorefrontPrice))');
    expect(customerRouteLines.filter((line) => line.includes("...portalPricingPreviewMiddlewares"))).toHaveLength(1);
    expect(mount).toMatch(/const portalPaymentMiddlewares = \[isAuthenticated, portalContext, authorizeStaffPreviewPayment, portalPaymentLimiter,[^\]]*await requirePortalAction\(req, 'payment'\); next\(\);[^\]]*catch \(error\) \{ sendPortalError\(res, error\); \}[^\]]*\]/);
    for (const line of customerRouteLines.filter(line => /app\.post\(.*\/payments\/stripe\//.test(line))) expect(line).toContain('...portalPaymentMiddlewares');
  });

  test("the canonical contract documents the supported portal surface and explicit exclusions", () => {
    const contract = read("docs/CUSTOMER_PORTAL_CONTRACT.md");

    for (const path of [
      "/api/portal/me",
      "/api/portal/dashboard",
      "/api/portal/statement",
      "/api/portal/statement/pdf",
      "/api/portal/profile",
      "/api/portal/invoices/:id/payments/stripe/create-intent",
      "/api/portal/invoices/:id/payments/stripe/confirm",
      "/api/portal/proofs/:id/approve",
      "/api/portal/quotes/:id/approve",
      "/api/portal/quotes/:id/files",
      "/api/portal/orders/:id/files",
    ]) {
      expect(contract).toContain(path);
    }
    expect(contract).toContain("customerId");
    expect(contract).toContain("EPS automatic portal settlement is explicitly out of scope");
    expect(contract).toContain("MCP dependency");
  });

  test("record, file, and action handlers resolve scope before working with portal data", () => {
    const service = read("server/services/portal.service.ts");
    const scopedHandlers = [
      "getPortalSession",
      "getPortalDashboard",
      "getPortalCustomerStatement",
      "getPortalProfile",
      "updatePortalProfile",
      "listPortalInvoices",
      "getPortalInvoice",
      "visiblePortalInvoicePdf",
      "listPortalOrders",
      "getPortalOrder",
      "listPortalProofs",
      "getPortalProof",
      "listPortalQuotes",
      "getPortalQuote",
      "approvePortalQuote",
      "declinePortalQuote",
      "requestPortalQuoteRevision",
    ];

    for (const handler of scopedHandlers) {
      expect(sourceForExport(service, handler)).toContain("getPortalScope(req)");
    }
    expect(sourceForExport(service, "getPortalCustomerStatementPdf")).toContain("getPortalCustomerStatement(req)");
    expect(sourceForFunction(service, 'getPortalInvoicePdf')).toMatch(/await visiblePortalInvoicePdf\(req, invoiceId\);\s*if \(!selected\) return null;/);
    expect(sourceForFunction(service, 'visiblePortalInvoicePdf')).toMatch(/await getPortalInvoiceForPayment\(scope, invoiceId\);\s*if \(!invoice \|\| !isInvoiceCustomerVisible\(invoice\)\) return null;/);
    const lookup = sourceForFunction(service, 'getPortalInvoiceForPayment');
    for (const predicate of ['eq(invoices.id, invoiceId)', 'eq(invoices.organizationId, scope.organizationId)', 'eq(canonicalInvoiceCustomerId, scope.customerId)']) expect(lookup).toContain(predicate);
  });

  test("statement reads and its PDF derive the customer exclusively from portal scope", () => {
    const routes = read("server/routes/portal.routes.ts");
    const service = read("server/services/portal.service.ts");

    expect(routes).toContain('app.get("/api/portal/statement", ...portalMiddlewares, portalGet(getPortalCustomerStatement))');
    expect(routes).toContain('app.get("/api/portal/statement/pdf", ...portalMiddlewares, portalStatementPdf())');
    expect(sourceForExport(service, "getPortalCustomerStatement")).toContain("getPortalScope(req)");
    expect(sourceForExport(service, "getPortalCustomerStatement")).toContain("customerId: scope.customerId");
    expect(sourceForExport(service, "getPortalCustomerStatement")).toContain("getCustomerStatement");
    expect(sourceForExport(service, "getPortalCustomerStatementPdf")).toContain("getPortalCustomerStatement(req)");
    expect(sourceForExport(service, "getPortalCustomerStatementPdf")).toContain("generateCustomerStatementPdfBytes");
  });

  test("file downloads are backend-scoped and never routed through object storage directly from the portal", () => {
    const routes = read("server/routes/portal.routes.ts");
    const service = read("server/services/portal.service.ts");
    const frontend = read("client/src/hooks/usePortal.ts");

    expect(routes).toContain("portalFileDownload(getPortalInvoiceFileDownload)");
    expect(routes).toContain("portalFileDownload(getPortalOrderFileDownload)");
    expect(routes).toContain("portalFileDownload(getPortalQuoteFileDownload)");
    expect(routes).toContain("portalProofFileDownload(getPortalProofFileDownload)");
    expect(service).toContain("loadVisibleOrderAttachments(scope, orderId)");
    expect(service).toContain("loadVisibleQuoteAttachments(scope, quoteId)");
    expect(sourceForExport(service, "getPortalProofFileDownload")).toContain("selectPortalProofFile(req,proofId)");
    expect(sourceForFunction(service, 'selectPortalProofFile')).toContain("loadPortalProofRows(scope, proofId)");
    expect(frontend).not.toContain("/api/objects/");
  });

  test("customer file submissions stay inside the portal boundary and are scoped before canonical storage writes", () => {
    const routes = read("server/routes/portal.routes.ts");
    const service = read("server/services/portal.service.ts");

    expect(routes).toContain('app.post("/api/portal/orders/:id/files", ...portalMiddlewares, portalPostById("id", submitPortalOrderFile))');
    expect(routes).toContain('app.post("/api/portal/quotes/:id/files", ...portalMiddlewares, portalPostById("id", submitPortalQuoteFile))');
    expect(service).toContain("const scope = getPortalScope(args.req)");
    expect(service).toContain("getScopedPortalQuoteId(scope, args.entityId)");
    expect(service).toContain("getScopedPortalOrderId(scope, args.entityId)");
    expect(service).toContain("storageApplicationService.finalizeUpload");
    expect(service).toContain('portalFileCategory: "customer_upload"');
    expect(service).toContain('reviewStatus: "pending_review"');
    expect(service).toContain("finalArtwork: false");
  });

  test("quote actions are scoped, serialized, audited, and use the canonical quote conversion service", () => {
    const service = read("server/services/portal.service.ts");

    for (const action of ["approvePortalQuote", "declinePortalQuote", "requestPortalQuoteRevision"]) {
      const actionSource = sourceForExport(service, action);
      expect(actionSource).toContain("getPortalScope(req)");
      expect(actionSource).toContain("lockPortalQuoteAction");
      expect(actionSource).toContain("getScopedPortalQuoteRecord(scope, quoteId)");
      expect(actionSource).toContain("writePortalQuoteAudit");
    }
    expect(sourceForExport(service, "approvePortalQuote")).toContain("canonicalOrderOperations.convertQuoteToOrder({");
  });

  test("Stripe payment confirmation verifies server-side Stripe state and scoped metadata before invoice mutation", () => {
    const service = read("server/services/portal.service.ts");
    const createIntent = sourceForExport(service, "createPortalStripePaymentIntent");
    const confirm = sourceForExport(service, "confirmPortalStripePayment");

    expect(createIntent).toContain("getPortalInvoiceForPayment(scope, invoiceId)");
    expect(createIntent).toContain("organizationId: scope.organizationId");
    expect(createIntent).toContain("return createPortalStripePaymentIntentLocked(req, invoiceId)");
    const locked = sourceForFunction(service, 'createPortalStripePaymentIntentLocked');
    expect(locked).toContain('getPortalInvoiceForPayment(scope, invoiceId)');
    expect(locked).toMatch(/await reserveStripePaymentAttempt\(\{\s*organizationId: scope.organizationId,\s*invoiceId: invoice.id,/);
    expect(confirm).toContain("getPortalInvoiceForPayment(scope, invoiceId)");
    expect(confirm).toContain("stripe.paymentIntents.retrieve(paymentIntentId");
    expect(confirm).toContain("metadata.organizationId");
    expect(confirm).toContain("metadata.invoiceId");
    expect(confirm).toContain('await requirePortalAction(req, "payment")');
    expect(confirm).toMatch(/if \(attempt\) \{\s*if \(piStatus !== 'succeeded'\) assertStripeAttemptIntent\(attempt as any, pi\);\s*else if \(metadata.stripePaymentAttemptId !== attempt.id \|\| metadata.stripeAccountId !== attempt.stripeAccountId\)/);
    expect(confirm).toContain('await captureAndApplyStripeObservation(');
    expect(confirm).not.toContain("req.body.status");
    expect(confirm).not.toContain("req.body.success");
  });
});
