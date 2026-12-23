import { randomUUID } from "node:crypto";
import { orderNavigationBatch } from '@shared/orderNavigationDiagnostics';
import { bindOrderTrace, navigationStep, startOrderTrace } from './orderNavigationTrace';

jest.mock('@/lib/queryClient', () => ({ apiFetch: jest.fn().mockResolvedValue({ ok: true }) }));

beforeEach(() => {
  Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: randomUUID });
  jest.useFakeTimers();
  localStorage.clear();
  history.replaceState(null, '', '/orders/private-id?token=never-record');
  document.body.innerHTML = '<div role="tablist" aria-label="Open workspaces"><button role="tab" aria-selected="true" title="Private order — unsaved changes">Customer</button></div>';
});
afterEach(() => {
  jest.useRealTimers();
  document.body.innerHTML = '';
  localStorage.clear();
});
const read = (scope: string) => JSON.parse(localStorage.getItem('ph.order-navigation.v1:' + scope) ?? '[]');

test('capture expires, is scoped to the current staff shell and retains at most five short sequences', () => {
  const unbind = bindOrderTrace('first');
  for (let i = 0; i < 7; i++) startOrderTrace('artwork-picker');
  for (let i = 0; i < 40; i++) navigationStep('route');
  expect(read('first')).toHaveLength(5);
  expect(read('first')[0].events).toHaveLength(32);
  const old = startOrderTrace('line-save');
  jest.advanceTimersByTime(120001);
  old('written');
  expect(read('first')[0].events).toHaveLength(1);
  unbind();
  const stop = bindOrderTrace('second');
  startOrderTrace('artwork-drop');
  old('reading');
  stop();
  expect(read('second')).toHaveLength(1);
  expect(read('second')[0].events).toHaveLength(1);
  expect(read('first')[0].operation).toBe('line-save');
});

test('only fixed control and route categories can be delivered', () => {
  const stop = bindOrderTrace('test');
  startOrderTrace('line-save');
  document.querySelector('button')!.click();
  stop();
  const [batch] = read('test');
  expect(orderNavigationBatch.parse(batch).events[1]).toMatchObject({
    control: 'tab', targetTab: 0, selectedTab: 0, path: '/orders/:id', dirty: true,
  });
  expect(JSON.stringify(batch)).not.toMatch(/private|customer|token|never-record/i);
  for (const extra of [{organizationId:'spoof'}, {fileName:'art.pdf'}, {build:'customer.pdf'}]) {
    expect(orderNavigationBatch.safeParse({...batch,...extra}).success).toBe(false);
  }
  for (const extra of [{path:location.href}, {value:'private'}, {phase:'private'}, {control:'customer'}]) {
    expect(orderNavigationBatch.safeParse({...batch, events:[{...batch.events[0],...extra}]}).success).toBe(false);
  }
});
