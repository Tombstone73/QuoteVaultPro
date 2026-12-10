import { afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';

const staff = jest.fn<() => Promise<boolean>>();
const portal = jest.fn<() => Promise<boolean>>();
const portalDeadline = jest.fn<() => Promise<Date | null>>();
jest.unstable_mockModule('../services/staffAccountNotice', () => ({ deliverStaffAccountNotice: staff }));
jest.unstable_mockModule('../services/portalMailWorker', () => ({
  deliverNextPortalMail: portal,
  nextPortalMailReconciliationAt: portalDeadline,
}));
let staffAccountNoticeScheduler: typeof import('../services/accountMailScheduling').staffAccountNoticeScheduler;
let portalMailScheduler: typeof import('../services/accountMailScheduling').portalMailScheduler;
beforeAll(async () => {
  ({ staffAccountNoticeScheduler, portalMailScheduler } = await import('../services/accountMailScheduling'));
});

const MINUTE = 60_000;
const start = new Date('2026-12-10T04:00:00Z');

beforeEach(() => {
  jest.useFakeTimers({ now: start });
  staff.mockReset().mockResolvedValue(false);
  portal.mockReset().mockResolvedValue(false);
  portalDeadline.mockReset().mockResolvedValue(null);
});
afterEach(() => {
  staffAccountNoticeScheduler.stop();
  portalMailScheduler.stop();
  jest.useRealTimers();
});

test('committed wakes do no work when the workers are disabled', async () => {
  staffAccountNoticeScheduler.wake();
  portalMailScheduler.wake();
  await jest.advanceTimersByTimeAsync(5 * 60 * MINUTE);
  expect(staff).not.toHaveBeenCalled();
  expect(portal).not.toHaveBeenCalled();
  expect(portalDeadline).not.toHaveBeenCalled();
});

test('staff invites and resets drain after a wake, with startup and four-hour recovery only when idle', async () => {
  staffAccountNoticeScheduler.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(staff).toHaveBeenCalledTimes(1);
  staff.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  staffAccountNoticeScheduler.wake();
  staffAccountNoticeScheduler.wake();
  await jest.advanceTimersByTimeAsync(0);
  expect(staff).toHaveBeenCalledTimes(4);
  await jest.advanceTimersByTimeAsync(4 * 60 * MINUTE - 1);
  expect(staff).toHaveBeenCalledTimes(4);
  await jest.advanceTimersByTimeAsync(1);
  expect(staff).toHaveBeenCalledTimes(5);
});

test('portal wakes promptly, handles a known reconciliation deadline, and sweeps before reviewed mail expires', async () => {
  portalMailScheduler.start();
  await jest.advanceTimersByTimeAsync(0);
  expect(portal).toHaveBeenCalledTimes(1);
  portal.mockResolvedValueOnce(true);
  portalDeadline.mockResolvedValueOnce(new Date(Date.now() + 6 * MINUTE));
  portalMailScheduler.wake();
  await jest.advanceTimersByTimeAsync(0);
  expect(portal).toHaveBeenCalledTimes(3);
  await jest.advanceTimersByTimeAsync(6 * MINUTE - 1);
  expect(portal).toHaveBeenCalledTimes(3);
  await jest.advanceTimersByTimeAsync(1);
  expect(portal).toHaveBeenCalledTimes(4);
  await jest.advanceTimersByTimeAsync(24 * MINUTE - 1);
  expect(portal).toHaveBeenCalledTimes(4);
  await jest.advanceTimersByTimeAsync(1);
  expect(portal).toHaveBeenCalledTimes(5);
});
