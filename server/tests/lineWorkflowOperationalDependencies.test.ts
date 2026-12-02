import { expect, test } from '@jest/globals';
import { lineWorkflowOperationalDependencies } from '../services/lineWorkflowOperationalDependencies';

test('unchanged or same-bucket Design progress does not recalculate the Design badge', () => {
  expect(lineWorkflowOperationalDependencies(
    { workflowState: 'needs_design', lifecycleStatus: 'new', ownerStationKey: 'design' },
    { workflowState: 'in_design', lifecycleStatus: 'new', ownerStationKey: 'design' },
  )).toEqual([]);
  expect(lineWorkflowOperationalDependencies(
    { workflowState: 'in_design', lifecycleStatus: 'new', ownerStationKey: 'design' },
    { workflowState: 'in_design', lifecycleStatus: 'new', ownerStationKey: 'design' },
  )).toEqual([]);
});

test('Design completion and proof gate handoff affect only their candidate queues', () => {
  expect(lineWorkflowOperationalDependencies(
    { workflowState: 'in_design', requiresProofApproval: true, requiresPrepress: true, ownerStationKey: 'design' },
    { workflowState: 'awaiting_proof_approval', requiresProofApproval: true, requiresPrepress: true, ownerStationKey: 'prepress' },
  )).toEqual(['design.queue', 'proofing.queue', 'prepress.queue']);
});

test('station move names both affected boards and production overview', () => {
  expect(lineWorkflowOperationalDependencies(
    { workflowState: 'in_production', lifecycleStatus: 'in_production', ownerStationKey: 'flatbed' },
    { workflowState: 'in_production', lifecycleStatus: 'in_production', ownerStationKey: 'wide_roll' },
  )).toEqual(['production.overview', 'production.flatbed', 'production.roll']);
});

test('line completion affects fulfillment readiness even without a station change', () => {
  expect(lineWorkflowOperationalDependencies(
    { workflowState: 'in_production', lifecycleStatus: 'in_production', ownerStationKey: 'flatbed' },
    { workflowState: 'completed', lifecycleStatus: 'complete', ownerStationKey: 'flatbed' },
  )).toEqual(['fulfillment.queue']);
});

test('production bypass changes fulfillment eligibility without a workflow status change', () => {
  expect(lineWorkflowOperationalDependencies(
    { workflowState: 'new', lifecycleStatus: 'new', productionBypassed: false },
    { workflowState: 'no_production_required', lifecycleStatus: 'new', productionBypassed: true },
  )).toEqual(['fulfillment.queue']);
});
