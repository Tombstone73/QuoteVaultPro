import { describe, expect, test } from "@jest/globals";
import { readFileSync } from "node:fs";
import path from "node:path";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

describe("bulk invoice email delivery queue contract", () => {
  const route = source("server/routes/mvpInvoicing.routes.ts");
  const queue = source("server/services/invoiceBulkEmailQueue.service.ts");
  const presentation = source("server/services/invoiceEmailDeliveryPresentation.ts");
  const server = source("server/index.ts");
  const migration = source("server/db/migrations_v2/0191_bulk_invoice_email_delivery_queue.sql");
  const retrySafetyMigration = source("server/db/migrations_v2/0199_invoice_email_delivery_retry_safety.sql");
  const client = source("client/src/pages/invoices.tsx");
  const v2Contracts = source("v2/src/modules/billing/contracts.ts");

  test("uses canonical recipient resolution for a bounded, tenant-scoped queue request", () => {
    const batchRoute = route.slice(route.indexOf('app.post("/api/invoices/batch-send"'));
    expect(batchRoute).toContain("requireOrgOwnerAdmin");
    expect(batchRoute).toContain("resolveInvoiceEmailRecipientsForOperations");
    expect(batchRoute).toContain("getBulkInvoiceEmailQueueConfig");
    expect(batchRoute).toContain("enqueueBulkInvoiceEmailCampaign");
    expect(batchRoute).toContain("dryRun");
    expect(batchRoute).not.toContain("await sendInvoiceEmailForOperations(");
  });

  test("keeps PDF, provider delivery, logs, and audit writes on the one canonical sender", () => {
    const emailService = source("server/emailService.ts");
    expect(route).toContain("registerCanonicalInvoiceEmailSender(sendInvoiceEmailForOperations)");
    expect(queue).toContain("canonicalInvoiceEmailSender");
    expect(queue).toContain("canonicalInvoiceEmailSender!({");
    expect(queue).not.toContain("withInvoiceEmailSendDeadline");
    expect(route).toContain("withInvoiceEmailPreparationTimeout");
    expect(route).toContain("generateInvoicePdfBytes");
    expect(route).toContain("createInvoicePdfEmailAttachment");
    expect(route).toContain("buildInvoiceEmailSentAudit");
    expect(route).toContain('logQueueDeliveryStage("gmail_accepted"');
    expect(route).toContain('logQueueDeliveryStage("delivery_persistence_completed"');
    expect(route).toContain("recordInvoiceEmailDeliveryStage");
    expect(queue).toContain("lastStage");
    // PostgreSQL cannot infer a prepared parameter's type for jsonb_build_object
    // without this explicit text cast. The provider-boundary stage must never
    // abort a queued send before Gmail is called.
    expect(queue).toContain("'lastStage', ${stage}::text");
    expect(emailService.indexOf("markInvoiceEmailDeliveryProviderSubmissionStarted")).toBeLessThan(emailService.indexOf("gmail.users.messages.send"));
    expect(route).not.toContain("markInvoiceEmailDeliveryProviderSubmissionStarted");
  });

  test("persists one active job per invoice-recipient-version and claims it safely", () => {
    expect(migration).toContain("invoice_id varchar NOT NULL REFERENCES invoices(id)");
    expect(migration).toContain("invoice_version integer NOT NULL");
    expect(retrySafetyMigration).toContain("invoice_email_delivery_jobs_active_guard_uidx");
    expect(retrySafetyMigration).toContain("WHERE status IN ('queued', 'processing', 'retrying', 'needs_review')");
    expect(queue).toContain("FOR UPDATE SKIP LOCKED");
    expect(queue).toContain("pg_advisory_xact_lock");
    expect(queue).toContain("claim_expires_at");
    expect(queue).toContain("BULK_INVOICE_EMAIL_SPACING_SECONDS");
  });

  test("keeps same-recipient invoices as independently durable messages", () => {
    expect(queue).toContain('deliveryMode: "individual_invoice_messages"');
    expect(queue).toContain('"individual_invoice_message"');
    expect(migration).toContain("(organization_id, invoice_id, recipient_key, invoice_version)");
    expect(migration).not.toContain("  invoice_ids jsonb");
  });

  test("uses durable per-organization available_at slots instead of a rate-window gate", () => {
    expect(queue).toContain("bulk-invoice-email-schedule:");
    expect(queue).toContain('SELECT max(available_at) AS "latestScheduledAt"');
    expect(queue).toContain("availableAt: nextAvailableAt");
    expect(queue).toContain("nextAvailableAt.getTime() + config.spacingSeconds * 1000");
    expect(queue).not.toContain("BULK_INVOICE_EMAIL_RATE_LIMIT");
    expect(queue).not.toContain("BULK_INVOICE_EMAIL_RATE_WINDOW_SECONDS");
  });

  test("does not retry an ambiguous provider result automatically", () => {
    expect(queue).toContain('status: needsReview ? "needs_review"');
    expect(queue).toContain("Delivery outcome is uncertain. Review before retrying to avoid a duplicate email");
    expect(queue).toContain("getInvoiceEmailDeliveryFailureKind");
    expect(queue).toContain("isAmbiguousProviderFailure");
    expect(queue).toContain("maxAttempts");
  });

  test("bounds preparation at its source and only treats a provider-boundary outcome as ambiguous", () => {
    expect(queue).toContain("attempt_count < max_attempts");
    expect(queue).toContain("DEFAULT_CLAIM_SECONDS = 60");
    expect(route).toContain("Invoice artwork preparation");
    expect(route).toContain("Invoice PDF generation");
    expect(queue).toContain("beginClaimHeartbeat");
    expect(queue).toContain("queueStage', 'provider_submitting'");
    expect(queue).toContain("metadata->>'queueStage' = 'provider_submitting' THEN 'needs_review'");
    expect(queue).toContain("providerStarted &&");
    expect(queue).toContain("ORDER BY available_at ASC, created_at ASC");
    expect(queue).toContain("Email preparation stopped before provider submission at ");
    expect(queue).toContain("lastStage");
    expect(queue).not.toContain("OR (status = 'processing' AND claim_expires_at <= now())");
  });

  test("processes exactly one oldest eligible job per worker tick at the one-minute cadence", () => {
    expect(queue).toContain("tickLimit: 1");
    expect(queue).toContain("spacingSeconds: boundedInteger(process.env.BULK_INVOICE_EMAIL_SPACING_SECONDS, DEFAULT_SPACING_SECONDS, 60, 3600)");
    expect(server).toContain("60_000");
  });

  test("permits a new explicit attempt after a retry-safe terminal failure but blocks active and ambiguous work", () => {
    expect(retrySafetyMigration).toContain("DROP INDEX IF EXISTS invoice_email_delivery_jobs_invoice_recipient_version_uidx");
    expect(queue).toContain('inArray(invoiceEmailDeliveryJobs.status, ["queued", "processing", "retrying", "needs_review"])');
    expect(route).toContain("The email provider outcome is uncertain. Check Gmail Sent before trying again");
  });

  test("clears an uncertain-delivery review without auto-queueing, with a separate explicit queue retry", () => {
    expect(queue).toContain("resolveInvoiceEmailDeliveryNeedsReview");
    expect(queue).toContain("FOR UPDATE");
    expect(queue).toContain('resolution: "verified_not_sent"');
    expect(queue).toContain("originalNeedsReviewJobId");
    expect(queue).toContain("retryThroughQueue?: boolean");
    expect(queue).toContain('status: "failed"');
    expect(queue).toContain("if (!input.retryThroughQueue)");
    expect(queue).toContain("needs-review-retry:");
    expect(retrySafetyMigration).toContain("invoice_email_delivery_jobs_active_guard_uidx");
    expect(route).toContain('app.post("/api/invoices/email-queue/:jobId/resolve"');
    expect(route).toContain("invoice_email_delivery_verified_not_sent");
  });

  test("uses the durable queue for interactive and bulk invoice delivery", () => {
    const directSendRoute = route.slice(route.indexOf('app.post("/api/invoices/:id/send"'), route.indexOf('app.post("/api/invoices/batch-send"'));
    expect(directSendRoute).toContain("queueInteractiveInvoiceEmailForOperations");
    expect(directSendRoute).toContain("res.status(202)");
    expect(directSendRoute).not.toContain("await sendInvoiceEmailForOperations(");
    expect(queue).toContain("enqueueInteractiveInvoiceEmailCampaign");
    expect(queue).toContain('"interactive_invoice_message"');
    expect(queue).toContain("subject: candidate.subject?.trim() || null");
    expect(queue).toContain("message: candidate.message?.trim() || null");
    expect(queue).toContain("subject: job.metadata?.subject || undefined");
    expect(queue).toContain("message: job.metadata?.message || undefined");
    expect(route).toContain("subject: draft.subject");
    expect(route).toContain("message: draft.message");
    expect(route).toContain("subject: typeof input.subject === \"string\" ? input.subject : defaultDraft.subject");
    expect(route).toContain("message: typeof input.message === \"string\" ? input.message : defaultDraft.message");
    expect(route).toContain("useTemplates: !input.deliveryJobId");
  });

  test("starts durable recovery and wakes new work after commit without an empty one-minute sweep", () => {
    expect(server).toContain("startBulkInvoiceEmailQueueWorker(bulkInvoiceEmailRecoveryInterval, bulkInvoiceEmailActiveInterval)");
    expect(server).not.toContain("setInterval(runBulkInvoiceEmailTick, bulkInvoiceEmailInterval)");
    expect(queue).toContain("if (campaign.queued > 0) wakeAfterCommittedEmailEnqueue(runner)");
    expect(queue).toContain("if (result.queued > 0) wakeAfterCommittedEmailEnqueue(connection)");
    expect(queue).toContain("getInvoiceEmailDeliveryStates");
    expect(queue).toContain("invoiceEmailDeliveryJobs.failureReason");
    expect(presentation).toContain("Durable queue states are delivery-operation history");
  });

  test("exposes a bounded tenant-scoped queue list and only the explicit review resolution mutation", () => {
    expect(route).toContain('app.get("/api/invoices/email-queue"');
    expect(route).toContain("listInvoiceEmailDeliveryJobs");
    expect(queue).toContain("InvoiceEmailQueueView");
    expect(queue).toContain("Math.min(100, input.pageSize)");
    expect(queue).toContain("eq(invoiceEmailDeliveryJobs.organizationId, input.organizationId)");
    expect(route).not.toContain('app.post("/api/invoices/email-queue/retry"');
  });

  test("registers the concrete queue path before the generic invoice-id route", () => {
    expect(route.indexOf('app.get("/api/invoices/email-queue"')).toBeLessThan(route.indexOf('app.get("/api/invoices/:id"'));
  });

  test("keeps a V1 bulk preflight while the one-invoice envelope opens the shared direct-send dialog", () => {
    expect(client).toContain("dryRun: true");
    expect(client).toContain("window.confirm(confirmation)");
    expect(client).toContain("sent approximately 1 minute apart");
    expect(client).toContain("InvoiceEmailSendDialog");
    expect(client).toContain("setQuickSendInvoice");
    expect(v2Contracts).toContain("BulkInvoiceDeliveryPort");
    expect(v2Contracts).toContain("queueBulkInvoiceDelivery");
  });
});
