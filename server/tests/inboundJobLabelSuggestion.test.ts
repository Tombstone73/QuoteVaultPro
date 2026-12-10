import { expect, test } from '@jest/globals';
import { suggestInboundJobLabel } from '../services/inboundOrders/inboundJobLabelSuggestion';

test.each([
  ['  Spring Parade Campaign ', 'Re: unrelated subject', '123', 'Spring Parade Campaign'],
  [null, 'Re: Fwd: Spring Parade Campaign', null, 'Spring Parade Campaign'],
  ['PO #123', 'Spring Parade Campaign', '123', 'Spring Parade Campaign'],
  ['AB-123', 'Re: Purchase Order #AB-123', 'AB-123', null],
  [null, 'Fwd: See attached.', null, null],
  [' ', null, null, null],
])('suggests a meaningful source label from %p and %p', (interpreted, subject, poNumber, expected) => {
  expect(suggestInboundJobLabel(interpreted, subject, poNumber)).toBe(expected);
});
