import {test,expect,afterAll} from '@jest/globals';
import {pool} from '../db';

// Invoked in a fresh Node/Jest process by the staging integration fixture. Its
// only input is the disposable PG connection and the expected committed job ID.
(process.env.PH_TEST_STAGE_RECOVERY_ID?test:test.skip)('recover a committed stage with no originating process memory',async()=>{
  const id=process.env.PH_TEST_STAGE_RECOVERY_ID!;
  expect((await pool.query('select state from artifact_stage_submissions where id=$1',[id])).rows[0].state).toBe('queued');
  const {recoverQueuedStages}=await import('../operations/stagingRequest');
  await Promise.all([recoverQueuedStages(),recoverQueuedStages()]);
  expect((await pool.query('select state from artifact_stage_submissions where id=$1',[id])).rows[0].state).toBe('ready');
},60000);
afterAll(()=>pool.end());
