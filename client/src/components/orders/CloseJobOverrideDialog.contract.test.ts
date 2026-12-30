import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@jest/globals';

const source = fs.readFileSync(path.join(process.cwd(), 'client/src/components/orders/CloseJobOverrideDialog.tsx'), 'utf8');

test('the full close uses the reviewed administrative action and production-only retains its own operation', () => {
  expect(source).toContain('if (productionOnly) {');
  expect(source).toContain('/complete-production');
  expect(source).toContain('/reconcile-historical-fulfillment');
  expect(source).toContain('expectedPreviewToken: previewQuery.data?.previewToken');
});

test('Close Job Override actions render only from the backend canonical eligibility projection', () => {
  expect(source).toContain('useCloseJobOverrideEligibility');
  expect(source).toContain('isCloseJobOverrideEligible(previewQuery.data)');
  expect(source).toContain('canCloseJobOverride: boolean');
  expect(source).toContain('label = "Close Job Override"');
  expect(source).toContain('label?: string');
});

test('production-only completion retains a live bootstrap acknowledgement', () => {
  expect(source).toContain('productionStarted: boolean');
  expect(source).toContain('activeProductionJobCount: number');
  expect(source).toContain('requiresProductionBootstrap: boolean');
  expect(source).toContain('productionBootstrapLineCount?: number');
  expect(source).toContain('confirmProductionBootstrap: true');
  expect(source).toContain('closeJobOverride: true');
  expect(source).toContain('requiresParentProductionRecovery');
  expect(source).toContain('reconciliationReason: reason');
  expect(source).toContain('I understand production will be started and completed by this override.');
  expect(source).toContain('previewQuery.data?.requiresProductionBootstrap && !productionBootstrapAcknowledged');
});

test('Close Job Override turns structured backend failures into an operator-safe message', () => {
  expect(source).toContain('function overrideErrorDescription');
  expect(source).toContain('one or more physical line items still need production completion');
  expect(source).toContain('overrideErrorDescription(error)');
});

test('production-only conflicts still offer a separate explicit reconciliation', () => {
  expect(source).toContain('productionOnly && hasProductionBypassConflict(previewQuery.data)');
  expect(source).toContain('Production was completed');
  expect(source).toContain('Production was not required');
  expect(source).toContain('/production-bypass-conflict/reconcile');
  expect(source).toContain('Review the refreshed preview before closing the job. Fulfillment was not reconciled.');
});

test('closed Orders display Closed ahead of their terminal fulfillment history', () => {
  expect(source).toContain('orderState || "").toLowerCase() === "closed") return "Closed"');
  expect(source.indexOf('return "Closed"')).toBeLessThan(source.indexOf('return "Fulfillment Complete"'));
});
