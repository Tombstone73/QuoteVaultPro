import { and, eq } from 'drizzle-orm';
import { localBridgeAgents, type directPrintJobs } from '@shared/schema';
import { db } from '../db';
import { afterOperationalCommit } from './operationalDependencyEvents';
import { notifyPrintAgentOfQueuedWork } from './printAgentWakeDelivery';

export function scheduleDirectPrintWake(job: Pick<typeof directPrintJobs.$inferSelect, 'organizationId' | 'agentId' | 'status'>) {
  const wake = { status: 'not_published', attempts: 0 };
  if (job.status !== 'queued') return wake;

  // The notified agent may list its queue before the HTTP response reaches staff.
  // A queued idempotent retry may safely signal again: only the claim can authorize printing.
  afterOperationalCommit(async () => {
    try {
      const [agent] = await db.select({ tokenHash: localBridgeAgents.tokenHash }).from(localBridgeAgents).where(and(
        eq(localBridgeAgents.organizationId, job.organizationId), eq(localBridgeAgents.id, job.agentId),
        eq(localBridgeAgents.status, 'active')));
      if (!agent) return;
      const result = await notifyPrintAgentOfQueuedWork(agent.tokenHash);
      wake.attempts = result.attempts;
      if (result.published) wake.status = 'published';
    } catch {
      console.warn('[PRINT AGENT WAKE] Could not notify the paired agent after queue commit.');
    }
  });
  return wake;
}
