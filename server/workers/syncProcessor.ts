/**
 * QuickBooks Sync Job Processor
 * Background worker that polls accounting_sync_jobs table and executes pending jobs
 */

import { db } from '../db';
import { accountingSyncJobs } from '../../shared/schema';
import { and, eq } from 'drizzle-orm';
import * as qbService from '../quickbooksService';
import { getWorkerIntervalOverride, logWorkerTick } from './workerGates';

// Track if worker is running to prevent multiple instances
let isRunning = false;
let workerInterval: NodeJS.Timeout | null = null;
let manualProcessing = Promise.resolve();

// Configuration
// Production: 60min, Non-production: 5min (gate keeps non-prod off unless explicitly enabled)
const DEFAULT_POLL_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_NON_PROD_POLL_INTERVAL_MS = 300_000;
const MAX_RETRIES = 3;

export function getQuickBooksSyncIntervalMs(): number {
  return getWorkerIntervalOverride(
    'QB_SYNC',
    DEFAULT_POLL_INTERVAL_MS,
    DEFAULT_NON_PROD_POLL_INTERVAL_MS,
    'QUICKBOOKS_SYNC_INTERVAL_MS'
  );
}

/**
 * Process a single sync job based on resource type and direction
 */
async function processSyncJob(job: any): Promise<void> {
  console.log(`[Sync Worker] Processing job ${job.id}: ${job.direction} ${job.resourceType}`);

  try {
    // Route to appropriate processor based on resource type and direction
    if (job.resourceType === 'customers') {
      if (job.direction === 'pull') {
        if (!job.organizationId) {
          throw new Error(`Cannot process pull job ${job.id}: missing organizationId`);
        }
        await qbService.processPullCustomers(job.id, job.organizationId);
      } else if (job.direction === 'push') {
        if (!job.organizationId) {
          throw new Error(`Cannot process push job ${job.id}: missing organizationId`);
        }
        await qbService.processPushCustomers(job.id, job.organizationId);
      }
    } else if (job.resourceType === 'invoices') {
      if (job.direction === 'pull') {
        if (!job.organizationId) {
          throw new Error(`Cannot process pull job ${job.id}: missing organizationId`);
        }
        await qbService.processPullInvoices(job.id, job.organizationId);
      } else if (job.direction === 'push') {
        if (!job.organizationId) {
          throw new Error(`Cannot process push job ${job.id}: missing organizationId`);
        }
        await qbService.processPushInvoices(job.id, job.organizationId);
      }
    } else if (job.resourceType === 'orders') {
      if (job.direction === 'pull') {
        if (!job.organizationId) {
          throw new Error(`Cannot process pull job ${job.id}: missing organizationId`);
        }
        await qbService.processPullOrders(job.id, job.organizationId);
      } else if (job.direction === 'push') {
        if (!job.organizationId) {
          throw new Error(`Cannot process push job ${job.id}: missing organizationId`);
        }
        await qbService.processPushOrders(job.id, job.organizationId);
      }
    } else {
      throw new Error(`Unknown resource type: ${job.resourceType}`);
    }

    console.log(`[Sync Worker] Job ${job.id} completed successfully`);
  } catch (error: any) {
    console.error(`[Sync Worker] Job ${job.id} failed:`, error);
    
    // Update job with error status (processor should have already done this, but as fallback)
    await db
      .update(accountingSyncJobs)
      .set({
        status: 'error',
        error: error.message || 'Unknown error',
        updatedAt: new Date(),
      })
      .where(eq(accountingSyncJobs.id, job.id));
    
    throw error;
  }
}

/**
 * Poll for pending sync jobs and process them
 */
async function pollAndProcessJobs(organizationId?: string): Promise<number> {
  if (isRunning) {
    console.log('[Sync Worker] Already processing jobs, skipping poll');
    return 0;
  }

  const startTime = Date.now();
  isRunning = true;
  let jobsProcessed = 0;

  try {
    // Fetch pending jobs
    const pendingJobs = await db
      .select()
      .from(accountingSyncJobs)
      .where(and(eq(accountingSyncJobs.status, 'pending'),organizationId === undefined ? undefined : eq(accountingSyncJobs.organizationId,organizationId)))
      .limit(10); // Process up to 10 jobs per poll

    if (pendingJobs.length === 0) {
      return 0;
    }

    console.log(`[Sync Worker] Found ${pendingJobs.length} pending job(s)`);

    // Process jobs sequentially to avoid overwhelming QB API
    for (const job of pendingJobs) {
      try {
        await processSyncJob(job);
        jobsProcessed++;
      } catch (error: any) {
        console.error(`[Sync Worker] Error processing job ${job.id}:`, error);
        // Continue with next job even if this one failed
      }
    }
    return pendingJobs.length;
  } catch (error: any) {
    console.error('[Sync Worker] Error in poll cycle:', error);
    return 0;
  } finally {
    isRunning = false;
    const duration = Date.now() - startTime;
    logWorkerTick('qb_sync', duration, jobsProcessed);
  }
}

/**
 * Start the background worker
 */
export function startSyncWorker(recoverSubmissions?:()=>Promise<void>): void {
  if (workerInterval) {
    console.log('[Sync Worker] Worker already running');
    return;
  }

  const intervalMs = getQuickBooksSyncIntervalMs();
  console.log(`[Sync Worker] Starting worker (poll interval: ${intervalMs}ms)`);

  // Run immediately on start
  const tick=async()=>{await pollAndProcessJobs();await recoverSubmissions?.();};
  tick().catch((error) => {
    console.error('[Sync Worker] Error in initial poll:', error);
  });

  // Then poll on interval
  workerInterval = setInterval(() => {
    tick().catch((error) => {
      console.error('[Sync Worker] Error in scheduled poll:', error);
    });
  }, intervalMs);
  workerInterval.unref?.();

  console.log('[Sync Worker] Worker started successfully');
}

/**
 * Stop the background worker
 */
export function stopSyncWorker(): void {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
    console.log('[Sync Worker] Worker stopped');
  }
}

/**
 * Get worker status
 */
export function getWorkerStatus(): {
  running: boolean;
  pollIntervalMs: number;
  isProcessing: boolean;
} {
  return {
    running: workerInterval !== null,
    pollIntervalMs: getQuickBooksSyncIntervalMs(),
    isProcessing: isRunning,
  };
}

/**
 * Manually trigger job processing (useful for testing or manual triggers)
 */
export async function triggerJobProcessing(organizationId: string): Promise<void> {
  if (!organizationId?.trim()) throw new Error('Organization required for manual sync');
  console.log('[Sync Worker] Manual trigger requested');
  // Serialize explicit requests without leaving an idle polling loop running.
  // A request can drain more than one batch of ten queued jobs.
  manualProcessing = manualProcessing.catch(() => {}).then(async () => {
    while (await pollAndProcessJobs(organizationId) === 10) { /* next bounded batch */ }
  });
  return manualProcessing;
}
