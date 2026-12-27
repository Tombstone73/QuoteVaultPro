import { afterAll, expect, jest, test } from '@jest/globals';
import { pool } from '../db';
import { createStaffRecoveryWorkers } from '../services/staffRecoveryWorkers';
import { recoverPendingSupportJobs } from '../services/ai/supportQueueRecovery';
import { recoverPendingOrderEffects } from '../services/orders/orderCreateEffects';
import { recoverQueuedUpsSubmissions } from '../services/ups/upsStaffSubmissions';
import { recoverQueuedStages } from '../operations/stagingRequest';

const minute = 60_000;
const emptyStart = new Date('2026-12-15T10:00:00Z');

afterAll(() => pool.end());

test('four enabled recovery workers issue fewer empty SQL queries over the same 12-minute clock window', async () => {
  const tables = ['feedback_ai_reviews', 'feedback_ai_triage_briefs', 'staff_order_create_effects', 'ups_staff_submissions', 'artifact_stage_submissions'];
  const { rows: [state] } = await pool.query(`select (
    exists(select 1 from feedback_ai_reviews where status = 'pending') or
    exists(select 1 from feedback_ai_triage_briefs where status = 'pending') or
    exists(select 1 from staff_order_create_effects where state in ('pending', 'linked')) or
    exists(select 1 from ups_staff_submissions where state = 'queued') or
    exists(select 1 from artifact_stage_submissions where state = 'queued')
  ) as pending`);
  if (state.pending) throw new Error('Run the empty-query measurement on its own disposable cluster.');
  const queries: string[] = [];
  const actualQuery = pool.query.bind(pool);
  const query = jest.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
    const config = args[0] as string | { text: string };
    const sql = typeof config === 'string' ? config : config.text;
    for (const table of tables) if (sql.match(new RegExp(`\\bfrom\\s+"?${table}"?\\b`, 'i'))) queries.push(table);
    return Reflect.apply(actualQuery, pool, args);
  }) as typeof pool.query);
  const enabled = {
    WORKERS_ENABLED: 'true',
    WORKER_SUPPORT_QUEUE_RECOVERY_ENABLED: 'true',
    WORKER_ORDER_CREATE_EFFECTS_ENABLED: 'true',
    WORKER_UPS_SUBMISSIONS_ENABLED: 'true',
    WORKER_ARTIFACT_STAGE_SUBMISSIONS_ENABLED: 'true',
    AI_BUG_REVIEW_STALE_MINUTES: '15',
    AI_TRIAGE_BRIEF_STALE_MINUTES: '15',
  };
  const restore = Object.fromEntries(Object.keys(enabled).map(key => [key, process.env[key]]));
  Object.assign(process.env, enabled);
  const active = new Set<Promise<unknown>>();
  const track = <T>(run: () => Promise<T>) => () => {
    const result = run();
    active.add(result);
    void result.then(() => active.delete(result), () => active.delete(result));
    return result;
  };
  const jobs = {
    SUPPORT_QUEUE_RECOVERY: track(recoverPendingSupportJobs),
    ORDER_CREATE_EFFECTS: track(() => recoverPendingOrderEffects(async () => { throw new Error('unexpected fixture order'); })),
    UPS_SUBMISSIONS: track(recoverQueuedUpsSubmissions),
    ARTIFACT_STAGE_SUBMISSIONS: track(recoverQueuedStages),
  };
  const workers = createStaffRecoveryWorkers(jobs);
  const count = () => tables.map(table => queries.filter(value => value === table).length);
  const advance = async (ms: number) => {
    await jest.advanceTimersByTimeAsync(ms);
    await Promise.all(active);
    await jest.advanceTimersByTimeAsync(0);
  };
  // Keep the network event loop real, advancing only the application clock.
  jest.useFakeTimers({ now: emptyStart, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  try {
    // Replay the removed intervals against the same real PostgreSQL selectors.
    // Their old startup checks are outside both steady-state measurements.
    const baseline = Object.values(jobs).map(run => setInterval(() => { void run(); }, minute));
    try {
      for (let elapsed = 0; elapsed < 12; elapsed++) await advance(minute);
      expect(count()).toEqual([12, 12, 12, 12, 12]);
    } finally { baseline.forEach(clearInterval); }
    queries.length = 0;
    jest.setSystemTime(emptyStart);
    workers.start();
    await advance(1);
    expect(count()).toEqual([1, 1, 1, 1, 1]);
    queries.length = 0;
    for (let elapsed = 0; elapsed < 12; elapsed++) await advance(minute);
    expect(count()).toEqual([3, 3, 12, 12, 12]);
    console.info('[staff recovery empty SELECTs] 12 minutes: 60 before, 42 after; 5 startup SELECTs counted separately');
    workers.stop();
    queries.length = 0;
    process.env.WORKERS_ENABLED = 'false';
    workers.start();
    workers.wake('ARTIFACT_STAGE_SUBMISSIONS');
    await advance(4 * minute);
    expect(count()).toEqual([0, 0, 0, 0, 0]);
  } finally {
    workers.stop();
    jest.useRealTimers();
    query.mockRestore();
    for (const [key, value] of Object.entries(restore)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}, 30_000);
