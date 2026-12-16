import { getInvoiceEmailDeliveryFailureKind } from "./invoiceEmailDeliveryFailure";
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { auditLogs, customers, lineItemProofVersions, orders } from "@shared/schema";
import { db } from "../db";
import { emailService } from "../emailService";
import { createProofAccessToken } from './proofAccessTokenService';
import {buildProofEmailHtml,buildDefaultProofEmailSubject,sanitizeEmailSubject} from './proofNotificationTemplate';

export type ProofDelivery = { status: "pending" | "accepted" | "failed" | "unknown"; retryable: boolean; message: string };

/** Called inside the proof workflow transaction, before tokens or recipients change. */
export async function claimProofEmailDelivery(tx: any, input: { organizationId: string; proofVersionId: string; actorUserId: string; requestId?: string }) {
  // Serialize the durable provider claim with customer transfers and proof-link revocation.
  await tx.execute(sql`select ${orders.id} from ${orders} join ${lineItemProofVersions}
    on ${lineItemProofVersions.orderId} = ${orders.id} and ${lineItemProofVersions.organizationId} = ${orders.organizationId}
    where ${orders.organizationId} = ${input.organizationId} and ${lineItemProofVersions.id} = ${input.proofVersionId}
    for update of ${orders}`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.organizationId}), hashtext(${`proof-email:${input.proofVersionId}`}))`);
  const attempts = await tx.select().from(auditLogs).where(and(
    eq(auditLogs.organizationId, input.organizationId), eq(auditLogs.entityType, "proof_email_delivery"),
    eq(auditLogs.entityId, input.proofVersionId),
  )).orderBy(desc(auditLogs.createdAt));
  if (attempts.some((attempt: any) => attempt.newValues?.status === "pending" || attempt.newValues?.status === "unknown")) {
    throw Object.assign(new Error("A proof email delivery is still pending or its outcome is unknown. Check email delivery before sending again; the proof version is preserved."), { statusCode: 409 });
  }
  if (input.requestId && attempts.some((attempt: any) => attempt.newValues?.requestId === input.requestId)) {
    throw Object.assign(new Error("This email request was already processed. Refresh the proof delivery status before starting a new send."), { statusCode: 409 });
  }
  const id = randomUUID();
  await tx.insert(auditLogs).values({ id, organizationId: input.organizationId, userId: input.actorUserId,
    actionType: "CREATE", entityType: "proof_email_delivery", entityId: input.proofVersionId,
    description: "Proof email delivery attempt", newValues: { requestId: input.requestId ?? id, status: "pending", retryable: false, message: "Email delivery is pending; customer approval status is separate." } });
  return id;
}

/** Transport acceptance is not customer receipt or approval. No private transport errors are returned. */
export async function deliverProofEmail(input: { organizationId: string; attemptId: string; to: string; subject: string; html: string }): Promise<ProofDelivery> {
  let delivery: ProofDelivery;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      emailService.sendEmail(input.organizationId, { to: input.to, subject: input.subject, html: input.html }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Proof email delivery timed out")), 45_000); }),
    ]);
    delivery = { status: "accepted", retryable: false, message: "Email service accepted the proof notification. Customer receipt and approval are not confirmed." };
  } catch (error) {
    const kind = getInvoiceEmailDeliveryFailureKind(error);
    const configurationFailure = /Email settings not configured|Gmail is not connected|Gmail OAuth app is not configured/i.test(error instanceof Error ? error.message : "");
    const uncertain = kind === "needs_review" || (kind !== "retryable" && !configurationFailure);
    delivery = uncertain
      ? { status: "unknown", retryable: false, message: "Email delivery outcome is unknown. Check sent mail before retrying; the proof remains available for review." }
      : { status: "failed", retryable: true, message: "Proof email delivery failed. Check email settings and retry notification for this exact version. The proof and customer response state are preserved." };
  }
  clearTimeout(timer);
  await db.update(auditLogs).set({ newValues: sql`coalesce(${auditLogs.newValues}, '{}'::jsonb) || ${JSON.stringify(delivery)}::jsonb`, description: `Proof email delivery ${delivery.status}` })
    .where(and(eq(auditLogs.organizationId, input.organizationId), eq(auditLogs.id, input.attemptId)));
  return delivery;
}

// Queued attempts contain only the reviewed destination and immutable proof identity.
// The customer credential is generated privately during dispatch, never saved in queue payloads.
export async function deliverQueuedStaffProof(attemptId?: string) {
  const job = await db.transaction(async tx => {
    const [attempt] = await tx.select().from(auditLogs).where(and(eq(auditLogs.entityType, 'proof_email_delivery'),
      sql`${auditLogs.newValues}->>'dispatch' = 'queued'`, sql`${auditLogs.newValues}->>'status' = 'pending'`, attemptId ? eq(auditLogs.id, attemptId) : undefined))
      .orderBy(auditLogs.createdAt).limit(1).for('update', { skipLocked: true });
    if (!attempt?.entityId || !attempt.userId) return;
    const payload = attempt.newValues as { recipient: string; proofFileId: string; customerId: string; origin: string; composer?:{subject:string|null;sentToName:string|null;customerMessage:string|null;fromName:string} };
    const [current] = await tx.select({ version: lineItemProofVersions, customerId: orders.customerId }).from(lineItemProofVersions)
      .innerJoin(orders, and(eq(orders.id, lineItemProofVersions.orderId), eq(orders.organizationId, attempt.organizationId)))
      .innerJoin(customers, and(eq(customers.id, orders.customerId), eq(customers.organizationId, attempt.organizationId)))
      .where(and(eq(lineItemProofVersions.id, attempt.entityId), eq(lineItemProofVersions.organizationId, attempt.organizationId))).limit(1).for('update');
    if (!current || current.version.status !== 'awaiting_response' || current.version.proofFileId !== payload.proofFileId || current.customerId !== payload.customerId || current.version.sentToEmail !== payload.recipient) {
      await tx.update(auditLogs).set({ newValues: { ...payload, dispatch: 'cancelled', status: 'failed', retryable: false, message: 'Proof or recipient changed before delivery.' } }).where(eq(auditLogs.id, attempt.id));
      return;
    }
    const token = await createProofAccessToken(tx, { organizationId: attempt.organizationId, proofVersionId: attempt.entityId, lineItemId: current.version.lineItemId,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), createdBy: attempt.userId });
    // Never automatically retry a submitting attempt: the provider might already have accepted it.
    await tx.update(auditLogs).set({ newValues: sql`${auditLogs.newValues} || '{"dispatch":"submitting"}'::jsonb` }).where(eq(auditLogs.id, attempt.id));
    return { organizationId: attempt.organizationId, attemptId: attempt.id, to: payload.recipient, version: current.version.customerVersionNumber ?? current.version.versionNumber,
      composer:payload.composer,link: `${payload.origin}/portal/proof/${encodeURIComponent(token.rawToken)}` };
  });
  if (!job) return;
  return deliverProofEmail({ organizationId: job.organizationId, attemptId: job.attemptId, to: job.to, subject: sanitizeEmailSubject(job.composer?.subject||buildDefaultProofEmailSubject(job.version)),
    html: job.composer?buildProofEmailHtml({...job.composer,proofLink:job.link,versionNumber:job.version}):`<p>Your proof (version ${job.version}) is ready for review.</p><p><a href="${job.link}">Review Proof</a></p>` });
}
