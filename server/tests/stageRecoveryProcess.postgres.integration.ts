import {test,expect,afterAll} from '@jest/globals';
import {pool} from '../db';

// Invoked in a fresh Node/Jest process by the staging integration fixture. Its
// only input is the disposable PG connection and the expected committed job ID.
(process.env.PH_TEST_STAGE_RECOVERY_ID?test:test.skip)('recover a committed stage with no originating process memory',async()=>{
  const id=process.env.PH_TEST_STAGE_RECOVERY_ID!;
  expect((await pool.query('select state from artifact_stage_submissions where id=$1',[id])).rows[0].state).toBe('queued');
  const {recoverQueuedStages}=await import('../operations/stagingRequest');
  const {createStaffRecoveryWorkers}=await import('../services/staffRecoveryWorkers');
  process.env.WORKERS_ENABLED = 'true';
  process.env.WORKER_ARTIFACT_STAGE_SUBMISSIONS_ENABLED = 'true';
  const noWork = async () => ({ processed: 0, nextDueAt: null });
  function instance() {
    let done!: () => void;
    let failed!: (error: unknown) => void;
    const firstSweep = new Promise<void>((resolve, reject) => { done = resolve; failed = reject; });
    const workers = createStaffRecoveryWorkers({
      SUPPORT_QUEUE_RECOVERY: noWork,
      ORDER_CREATE_EFFECTS: noWork,
      UPS_SUBMISSIONS: noWork,
      ARTIFACT_STAGE_SUBMISSIONS: async () => {
        try {
          const result = await recoverQueuedStages();
          done();
          return result;
        } catch (error) { failed(error); throw error; }
      },
    });
    return { workers, firstSweep };
  }
  const a = instance(), b = instance();
  try {
    a.workers.start();
    b.workers.start();
    await Promise.all([a.firstSweep, b.firstSweep]);
    expect((await pool.query('select state from artifact_stage_submissions where id=$1',[id])).rows[0].state).toBe('ready');
  } finally {
    a.workers.stop();
    b.workers.stop();
  }
},60000);
afterAll(()=>pool.end());
