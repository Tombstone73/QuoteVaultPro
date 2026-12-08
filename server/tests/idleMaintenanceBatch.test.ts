import { expect, jest, test } from '@jest/globals';
import { cleanupLineCreateRequests } from '../services/lineCreateRequests';

test('receipt cleanup stops after an empty or partial batch', async () => {
  const counts = [1000, 7];
  const execute = jest.fn(async () => ({ rows: [{ deleted: counts.shift() ?? 0 }] }));
  await cleanupLineCreateRequests({ execute } as any);
  expect(execute).toHaveBeenCalledTimes(2);
});

test('receipt cleanup retains the prior daily capacity without an unbounded loop', async () => {
  const execute = jest.fn(async () => ({ rows: [{ deleted: 1000 }] }));
  await cleanupLineCreateRequests({ execute } as any);
  expect(execute).toHaveBeenCalledTimes(24);
});
