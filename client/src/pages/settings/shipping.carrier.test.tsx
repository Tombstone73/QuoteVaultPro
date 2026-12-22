import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, jest, test } from '@jest/globals';
import { defaultShipmentCarrierFromSettings, inheritedShipmentCarrier } from '@shared/shippingCarrier';
import { apiCall } from '@/hooks/useFulfillment';
import ShippingSettings from './shipping';

jest.mock('@/hooks/useFulfillment', () => ({ apiCall: jest.fn() }));
jest.mock('@/hooks/usePrinterProfiles', () => ({
  usePrinterProfiles: () => ({ data: [] }),
  useSetDefaultPrinterProfile: () => ({}),
}));

test('default fills only unassigned shipments and leaves carrier conflicts unresolved', () => {
  const fallback = defaultShipmentCarrierFromSettings({ preferences: { defaultShipmentCarrier: ' ups ' } });
  expect(inheritedShipmentCarrier([null, 'Not Specified'], fallback)).toEqual({ carrier: 'UPS', carrierSelectionRequired: false });
  expect(inheritedShipmentCarrier([null, 'FedEx'], fallback).carrier).toBe('FedEx');
  expect(inheritedShipmentCarrier(['USPS', 'FedEx'], fallback)).toEqual({ carrier: null, carrierSelectionRequired: true });
  expect(defaultShipmentCarrierFromSettings({})).toBeNull();
  expect(defaultShipmentCarrierFromSettings({ preferences: { defaultShipmentCarrier: 'Other' } })).toBeNull();
  expect(inheritedShipmentCarrier([null]).carrier).toBeNull();
});

test('Shipping Settings saves and clears only the default carrier', async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const key = ['/api/organization/preferences'];
  client.setQueryData(key, { defaultShipmentCarrier: 'USPS', other: true });
  client.setQueryData(['ups', 'connection'], { configured: false });
  try {
    await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}><ShippingSettings /></QueryClientProvider></MemoryRouter>));
    const select = container.querySelector('select')!;
    expect(select.value).toBe('USPS');
    const save = Array.from(container.querySelectorAll('button')).find(b => b.textContent === 'Save carrier')!;
    for (const choice of ['Other', 'UPS', 'Not Specified']) {
      act(() => Simulate.change(select, { target: { value: choice } } as any));
      if (choice === 'Other') {
        expect(save.disabled).toBe(true);
        continue;
      }
      const defaultShipmentCarrier = choice === 'UPS' ? choice : null;
      jest.mocked(apiCall).mockResolvedValueOnce({ defaultShipmentCarrier }).mockResolvedValueOnce({ defaultShipmentCarrier, other: true });
      await act(async () => { Simulate.click(save); });
      expect(apiCall).toHaveBeenCalledWith('/api/organization/preferences/shipment-carrier',
        { method: 'PATCH', body: JSON.stringify({ defaultShipmentCarrier }) });
      expect(client.getQueryData(key)).toEqual({ defaultShipmentCarrier, other: true });
      expect(select.value).toBe(choice);
    }
  } finally {
    act(() => root.unmount());
    client.clear();
  }
});
