import { afterEach, expect, test } from '@jest/globals';
import { InProcessOperationalEventPublisher, setOperationalEventPublisher, subscribeToOperationalEvents,
  withOperationalEventScope, type OperationalDependencyEvent } from '../services/operationalDependencyEvents';
import { productionJobOperationalDependencies, stageProductionJobOperationalDependencies,
  stageProductionRunReservation } from '../services/productionOperationalDependencies';

afterEach(() => setOperationalEventPublisher(new InProcessOperationalEventPublisher()));

test('job status, notes and timer changes within the active population do not refresh badges', () => {
  expect(productionJobOperationalDependencies({ stationKey: 'flatbed', status: 'queued' },
    { stationKey: 'flatbed', status: 'in_progress' })).toEqual([]);
  expect(productionJobOperationalDependencies({ stationKey: 'flatbed', status: 'in_progress' },
    { stationKey: 'flatbed', status: 'paused' })).toEqual([]);
});

test('creation, station movement and completion identify only candidate production boards', () => {
  expect(productionJobOperationalDependencies(null, { stationKey: 'wide_roll', status: 'queued' }))
    .toEqual(['production.overview', 'production.roll']);
  expect(productionJobOperationalDependencies({ stationKey: 'flatbed', status: 'queued' },
    { stationKey: 'roll', status: 'queued' }))
    .toEqual(['production.overview', 'production.flatbed', 'production.roll']);
  expect(productionJobOperationalDependencies({ stationKey: 'flatbed', status: 'in_progress' },
    { stationKey: 'flatbed', status: 'done' }))
    .toEqual(['production.overview', 'production.flatbed']);
});

test('independent commits publish independently and rollback discards only its reservation', async () => {
  const events: OperationalDependencyEvent[] = [];
  const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
  await withOperationalEventScope(async () => {
    stageProductionJobOperationalDependencies({ organizationId: 'tenant-a', jobId: 'j1',
      previous: null, next: { stationKey: 'flatbed', status: 'queued' }, origin: 'staff' });
  });
  await expect(withOperationalEventScope(async () => {
    stageProductionRunReservation({ organizationId: 'tenant-a', runId: 'r1', stationKey: 'roll', changed: true, origin: 'staff' });
    throw new Error('rollback');
  })).rejects.toThrow('rollback');
  await withOperationalEventScope(async () => {
    stageProductionRunReservation({ organizationId: 'tenant-b', runId: 'r2', stationKey: 'roll', changed: true, origin: 'staff' });
  });
  expect(events).toMatchObject([
    { organizationId: 'tenant-a', dependencies: ['production.flatbed', 'production.overview'] },
    { organizationId: 'tenant-b', dependencies: ['production.overview', 'production.roll'] },
  ]);
  unsubscribe();
});
