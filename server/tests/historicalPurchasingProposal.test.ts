import { expect, test } from '@jest/globals';
import { digest, loadVendorPurchasingProposal, type PurchasingState } from '../services/assistant/historicalPurchasingProposal';

test('a correctly fingerprinted pre-selection-contract review cannot authorize GO', async () => {
  const scope = { organizationId: 'shop', userId: 'staff', conversationId: 'conversation' };
  const snapshot = { version: 1, review: {}, selections: {} };
  const fingerprint = digest({ scope, ...snapshot });
  // An old jsonb row is not guaranteed to have today's PurchasingState shape.
  const state = { ...snapshot, fingerprint } as unknown as PurchasingState;
  const readState = async () => ({ id: 'review', state });
  await expect(loadVendorPurchasingProposal(scope, 'review', fingerprint, { readState })).rejects.toThrow(/legacy purchasing review/i);
});
