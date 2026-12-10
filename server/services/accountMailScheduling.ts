import { createDurableQueueScheduler } from './durableQueueScheduler';
import { EXCEPTIONAL_RECOVERY_INTERVAL_MS } from './idleRecoveryConfig';

const BATCH_SIZE = 20;
// Reviewed portal mail expires one hour after submission. A missed post-commit
// wake must have a recovery window before then, even on a process that stays up.
export const PORTAL_MAIL_RECOVERY_INTERVAL_MS = 30 * 60_000;

function createMailScheduler(deliver: () => Promise<boolean>, recoveryIntervalMs: number,
  name: string, nextRecoveryAt: () => Promise<Date | null> = async () => null) {
  let moreWork = false;
  return createDurableQueueScheduler({
    recoveryIntervalMs,
    activeIntervalMs: 1_000,
    async run() {
      let processed = 0;
      for (; processed < BATCH_SIZE && await deliver(); processed++) { /* bounded drain */ }
      moreWork = processed === BATCH_SIZE;
      return processed;
    },
    nextDueAt: () => moreWork ? Promise.resolve(new Date()) : nextRecoveryAt(),
    onError: () => console.warn(`[${name}] Delivery deferred; provider submissions are never retried by the scheduler.`),
  });
}

export const staffAccountNoticeScheduler = createMailScheduler(
  async () => (await import('./staffAccountNotice')).deliverStaffAccountNotice(),
  EXCEPTIONAL_RECOVERY_INTERVAL_MS,
  'StaffAccountNotice',
);

export const portalMailScheduler = createMailScheduler(
  async () => (await import('./portalMailWorker')).deliverNextPortalMail(),
  PORTAL_MAIL_RECOVERY_INTERVAL_MS,
  'PortalMail',
  async () => (await import('./portalMailWorker')).nextPortalMailReconciliationAt(),
);
