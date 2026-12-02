import { describe, expect, jest, test } from '@jest/globals';
import { FulfillmentDashboardRepo } from '../services/fulfillment/repository';
import { resolveFulfillmentLineQuantity } from '../../shared/fulfillmentReadiness';

const baseOrder = {
  id: 'order-1', shippingMethod: 'ship', state: 'production_complete', status: 'ready_for_shipment',
  canceledAt: null, fulfillmentStatus: 'packed', productionCompletedAt: new Date(), updatedAt: new Date(),
};

function fixture(order: typeof baseOrder, quantity: Parameters<typeof resolveFulfillmentLineQuantity>[0]) {
  const selections: unknown[] = [];
  const responses: unknown[][] = [[order], [], [], []];
  const executor = { select: jest.fn((fields: unknown) => {
    selections.push(fields);
    const rows = responses.shift() ?? [];
    const chain: any = { then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve) };
    for (const method of ['from', 'leftJoin', 'innerJoin', 'groupBy', 'orderBy']) chain[method] = () => chain;
    chain.where = () => chain;
    return chain;
  }) };
  const repo = new FulfillmentDashboardRepo(executor as any);
  const fullQueue = jest.spyOn(repo, 'listFulfillmentQueue');
  (repo as any).getPickupRetentionDays = jest.fn(async () => 30);
  jest.spyOn(repo, 'listLineEligibility').mockResolvedValue([{
    orderId: order.id, projection: resolveFulfillmentLineQuantity(quantity),
  }] as any);
  return { repo, fullQueue, selections, responses };
}

describe('fulfillment sidebar count', () => {
  test('counts active physical work without constructing the queue or selecting large JSON', async () => {
    const { repo, fullQueue, selections } = fixture(baseOrder, {
      orderedQuantity: 10, productionCompleteQuantity: 10, shippedQuantity: 0,
    });
    expect(await repo.countFulfillmentQueue('org-1')).toBe(1);
    expect(fullQueue).not.toHaveBeenCalled();
    expect(selections.flatMap((fields) => Object.keys(fields as object)).join(',')).not.toMatch(/optionSelectionsJson|pbv2SnapshotJson|specsJson|selectedOptions/);
  });

  test('keeps partial, completed, canceled and pickup counts aligned with canonical visibility', async () => {
    const quantities = { orderedQuantity: 10, productionCompleteQuantity: 10, shippedQuantity: 0 };
    expect(await fixture(baseOrder, quantities).repo.countFulfillmentQueue('org-1')).toBe(1);
    expect(await fixture({ ...baseOrder, shippingMethod: 'pickup' }, quantities).repo.countFulfillmentQueue('org-1', { type: 'ship' })).toBe(0);
    expect(await fixture({ ...baseOrder, shippingMethod: 'pickup' }, quantities).repo.countFulfillmentQueue('org-1', { type: 'pickup' })).toBe(1);
    expect(await fixture({ ...baseOrder, status: 'canceled' }, quantities).repo.countFulfillmentQueue('org-1')).toBe(0);
    expect(await fixture({ ...baseOrder, state: 'closed', fulfillmentStatus: 'delivered' }, quantities).repo.countFulfillmentQueue('org-1')).toBe(0);
    expect(await fixture(baseOrder, { ...quantities, pickedUpQuantity: 4 }).repo.countFulfillmentQueue('org-1')).toBe(1);
  });

  test('requires opt-in for fulfilled history and applies pickup retention', async () => {
    const fulfilled = { orderedQuantity: 10, productionCompleteQuantity: 10, pickedUpQuantity: 10 };
    const historicalOrder = { ...baseOrder, shippingMethod: 'pickup', state: 'closed', fulfillmentStatus: 'delivered' };
    expect(await fixture(historicalOrder, fulfilled).repo.countFulfillmentQueue('org-1')).toBe(0);
    expect(await fixture(historicalOrder, fulfilled).repo.countFulfillmentQueue('org-1', { showArchived: true })).toBe(1);
    const archived = fixture(baseOrder, { orderedQuantity: 10, productionCompleteQuantity: 10 });
    archived.responses[3].push({ id: 'ticket-1', orderId: baseOrder.id, status: 'PICKED_UP', pickedUpAt: new Date('2020-01-01') });
    expect(await archived.repo.countFulfillmentQueue('org-1')).toBe(1); // shipping order ignores pickup tickets
    const pickup = fixture({ ...baseOrder, shippingMethod: 'pickup' }, { orderedQuantity: 10, productionCompleteQuantity: 10 });
    pickup.responses[3].push({ id: 'ticket-1', orderId: baseOrder.id, status: 'PICKED_UP', pickedUpAt: new Date('2020-01-01') });
    expect(await pickup.repo.countFulfillmentQueue('org-1')).toBe(0);
  });

  test('returns zero without downstream reads when there are no orders', async () => {
    const { repo, responses } = fixture(baseOrder, { orderedQuantity: 10, productionCompleteQuantity: 10 });
    responses[0] = [];
    const eligibility = jest.spyOn(repo, 'listLineEligibility');
    expect(await repo.countFulfillmentQueue('org-1')).toBe(0);
    expect(eligibility).not.toHaveBeenCalled();
  });

  test('counts an order once when multiple physical lines or jobs share it', async () => {
    const quantities = { orderedQuantity: 10, productionCompleteQuantity: 10 };
    const { repo } = fixture(baseOrder, quantities);
    jest.spyOn(repo, 'listLineEligibility').mockResolvedValue([
      { orderId: baseOrder.id, projection: resolveFulfillmentLineQuantity(quantities) },
      { orderId: baseOrder.id, projection: resolveFulfillmentLineQuantity(quantities) },
    ] as any);
    expect(await repo.countFulfillmentQueue('org-1')).toBe(1);
  });
});
