import { afterAll, expect, jest, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { asc, eq } from "drizzle-orm";
import { customerContactLinks, customerContacts, customers, emailSettings, invoiceEmailCampaigns, invoiceEmailDeliveryJobs, invoices, organizations, users } from "@shared/schema";
import { db, pool } from "../db";
import { emailService } from "../emailService";
import { registerMvpInvoicingRoutes } from "../routes/mvpInvoicing.routes";
import { runBulkInvoiceEmailQueueWorker } from "../services/invoiceBulkEmailQueue.service";

afterAll(async () => { await pool.end(); });

test("one resend queues one delivery per checked address and the same request cannot queue it twice", async () => {
  const send = jest.spyOn(emailService, "sendEmail")
    .mockImplementation(async (_orgId, email) => "test-message-for-" + email.to);
  const environment = jest.replaceProperty(process, "env", { ...process.env, APP_URL: "https://invoice-fixture.invalid" });
  try {
    const [org] = await db.insert(organizations).values({ name: "Disposable sender", slug: randomUUID() }).returning();
    const [user] = await db.insert(users).values({ email: "staff@example.invalid" }).returning();
    const [customer] = await db.insert(customers).values({ organizationId: org.id, companyName: "Disposable customer" }).returning();
    const recipientEmails = ["billing@example.invalid", "office@example.invalid", "owner@example.invalid"];
    const contacts = await db.insert(customerContacts).values(recipientEmails.map((email, index) => ({
      organizationId: org.id, firstName: "Contact " + index, lastName: "Fixture", email,
    }))).returning();
    await db.insert(customerContactLinks).values(contacts.map(({ id }) => ({
      organizationId: org.id, customerId: customer.id, contactId: id, isBilling: true,
    })));
    await db.insert(emailSettings).values({ organizationId: org.id, fromName: "Fixture", fromAddress: "sender@example.invalid" });

    const priorSendAt = new Date(Date.now() - 86_400_000);
    const [invoice] = await db.insert(invoices).values({
      organizationId: org.id, customerId: customer.id, createdByUserId: user.id, invoiceNumber: 123,
      status: "paid", subtotal: "20", total: "20", subtotalCents: 2000, totalCents: 2000, amountPaid: "20", balanceDue: "0",
      accountingApprovedAt: priorSendAt, accountingApprovedVersion: 1, lastSentAt: priorSendAt, lastSentVersion: 1,
    }).returning();
    const app = express();
    app.use(express.json());
    const authenticate: express.RequestHandler = (req, _res, next) => {
      Object.assign(req, { organizationId: org.id, actorOrgRole: "admin", user: { id: user.id } });
      next();
    };
    const tenant: express.RequestHandler = (_req, _res, next) => next();
    await registerMvpInvoicingRoutes(app, { isAuthenticated: authenticate, tenantContext: tenant });

    const path = "/api/invoices/" + invoice.id;
    const recipients = await request(app).get(path + "/email-recipients").expect(200);
    expect(recipients.body.data.recipients.map(({ email }: { email: string }) => email)).toEqual(recipientEmails);
    const firstDraft = await request(app).get(path + "/email-draft").expect(200);
    const secondDraft = await request(app).get(path + "/email-draft").expect(200);
    expect(secondDraft.body.data).toEqual(firstDraft.body.data);

    const payload = { ...secondDraft.body.data, recipientEmails };
    const key = randomUUID();
    const enqueue = () => request(app).post(path + "/send").set("Idempotency-Key", key).send(payload).expect(202);
    expect((await enqueue()).body.data.queued).toBe(3);
    expect((await enqueue()).body.data).toMatchObject({ queued: 0, replayed: true });
    const campaigns = await db.select().from(invoiceEmailCampaigns).where(eq(invoiceEmailCampaigns.organizationId, org.id));
    expect(campaigns).toHaveLength(1);
    const jobs = () => db.select().from(invoiceEmailDeliveryJobs).where(eq(invoiceEmailDeliveryJobs.invoiceId, invoice.id))
      .orderBy(asc(invoiceEmailDeliveryJobs.recipientEmail));
    expect((await jobs()).map(({ recipientEmail, status }) => ({ recipientEmail, status }))).toEqual(
      recipientEmails.map((recipientEmail) => ({ recipientEmail, status: "queued" })),
    );
    expect(send).not.toHaveBeenCalled();

    // Make the disposable jobs due without waiting out the normal per-address spacing.
    await db.update(invoiceEmailDeliveryJobs).set({ availableAt: new Date() }).where(eq(invoiceEmailDeliveryJobs.invoiceId, invoice.id));
    for (const _recipient of recipientEmails) {
      await expect(runBulkInvoiceEmailQueueWorker()).resolves.toMatchObject({ processed: 1, sent: 1 });
    }
    await expect(runBulkInvoiceEmailQueueWorker()).resolves.toMatchObject({ processed: 0 });
    expect(send.mock.calls.map(([, email]) => email.to).sort()).toEqual(recipientEmails);
    expect((await jobs()).map(({ status }) => status)).toEqual(["sent", "sent", "sent"]);
  } finally {
    send.mockRestore();
    environment.restore();
  }
});
