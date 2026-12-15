import { getAiBugReviewStaleMinutes, getAiTriageBriefStaleMinutes } from './ai/aiBugReviewConfig';
import { createDurableQueueScheduler, type QueueRecoveryResult } from './durableQueueScheduler';
import { isWorkerEnabled, logWorkerStatus } from '../workers/workerGates';

const MINUTE = 60_000;

type RecoveryJob = 'SUPPORT_QUEUE_RECOVERY' | 'ORDER_CREATE_EFFECTS' | 'UPS_SUBMISSIONS' | 'ARTIFACT_STAGE_SUBMISSIONS';
type Recover = () => Promise<QueueRecoveryResult>;

function supportRecoveryIntervalMs() {
  // Leave at least half of the supported pending window for a claim. The
  // four-minute ceiling also stays inside Railway's five-minute sleep floor.
  const staleMs = Math.min(getAiBugReviewStaleMinutes(), getAiTriageBriefStaleMinutes()) * MINUTE;
  return Math.max(MINUTE, Math.min(4 * MINUTE, Math.floor(staleMs / 2)));
}

const intervals: Record<RecoveryJob, () => number> = {
  SUPPORT_QUEUE_RECOVERY: supportRecoveryIntervalMs,
  // Keep the existing missed-wakeup bound for staff awaiting routing, a
  // carrier result, or a staged file. An in-process timer cannot wake Railway.
  ORDER_CREATE_EFFECTS: () => MINUTE,
  UPS_SUBMISSIONS: () => MINUTE,
  ARTIFACT_STAGE_SUBMISSIONS: () => MINUTE,
};

export function createStaffRecoveryWorkers(jobs: Record<RecoveryJob, Recover>) {
  const workers = new Map<RecoveryJob, ReturnType<typeof createDurableQueueScheduler>>();
  return {
    start() {
      for (const name of Object.keys(jobs) as RecoveryJob[]) {
        if (workers.has(name)) continue;
        const enabled = isWorkerEnabled(name);
        const recoveryIntervalMs = intervals[name]();
        logWorkerStatus(name, enabled, recoveryIntervalMs, 'startup, known deadlines and missed-wake recovery');
        if (!enabled) continue;
        const worker = createDurableQueueScheduler({
          run: jobs[name],
          recoveryIntervalMs,
          activeIntervalMs: 1_000,
          retryIntervalMs: MINUTE,
          onError: () => console.warn(`[${name}] Durable recovery did not finish.`),
        });
        workers.set(name, worker);
        worker.start();
      }
    },
    wake(name: RecoveryJob, at = Date.now()) {
      workers.get(name)?.wakeAt(at);
    },
    stop() {
      workers.forEach(worker => worker.stop());
      workers.clear();
    },
  };
}

let recoveryWorkers: ReturnType<typeof createStaffRecoveryWorkers> | undefined;

export function startStaffRecoveryWorkers(recoverOrderCreateEffects: Recover) {
  if (recoveryWorkers) return () => {};
  const workers = createStaffRecoveryWorkers({
    SUPPORT_QUEUE_RECOVERY: async () => (await import('./ai/supportQueueRecovery')).recoverPendingSupportJobs(),
    ORDER_CREATE_EFFECTS: recoverOrderCreateEffects,
    UPS_SUBMISSIONS: async () => (await import('./ups/upsStaffSubmissions')).recoverQueuedUpsSubmissions(),
    ARTIFACT_STAGE_SUBMISSIONS: async () => (await import('../operations/stagingRequest')).recoverQueuedStages(),
  });
  recoveryWorkers = workers;
  workers.start();
  return () => {
    workers.stop();
    if (recoveryWorkers === workers) recoveryWorkers = undefined;
  };
}

export function wakeStaffRecovery(name: RecoveryJob, at?: number) {
  recoveryWorkers?.wake(name, at);
}
