import { randomUUID } from 'node:crypto';
import { subscribeToOperationalEvents, type OperationalDependency } from './operationalDependencyEvents';
import { computeOperationalCounts, SIDEBAR_COUNT_DEPENDENCIES, type OperationalCountValues } from './operationalSummary';
import { OperationalRetentionScheduler } from './operationalRetentionScheduler';

export type BadgeMessage = {
  generation: string;
  version: number;
  kind: 'snapshot' | 'update' | 'stale';
  counts?: OperationalCountValues;
};
type Listener = (message: BadgeMessage) => void;
function notifyListener(listener: Listener, message: BadgeMessage): void {
  try {
    listener(message);
  } catch (error) {
    // A disconnected or faulty SSE response cannot turn a successful count
    // calculation into a tenant-wide retry.
    console.error('[OperationalCounts] Subscriber failed', { error });
  }
}
type Tenant = {
  listeners: Map<Listener, boolean>;
  counts: OperationalCountValues;
  pending: Set<OperationalDependency>;
  revision: number;
  version: number;
  timer?: ReturnType<typeof setTimeout>;
  retry?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  ready: boolean;
  failures: number;
};

/**
 * One calculation per tenant and batch, independent of browser count.
 * State exists only while a tenant has listeners; canonical records remain authoritative.
 */
export class OperationalCountCoordinator {
  readonly generation = randomUUID();
  private readonly tenants = new Map<string, Tenant>();
  private readonly unsubscribe: () => void;
  private readonly retention = new OperationalRetentionScheduler(undefined, id => this.invalidate(id, ['fulfillment.queue']));
  constructor(
    private readonly calculate: (organizationId: string, dependencies: readonly OperationalDependency[]) => Promise<OperationalCountValues> = computeOperationalCounts,
    private readonly debounceMs = 40,
  ) {
    this.unsubscribe = subscribeToOperationalEvents(event => {
      const state = this.tenants.get(event.organizationId);
      if (!state) return;
      const affected = event.kind === 'recovery'
        ? [...SIDEBAR_COUNT_DEPENDENCIES, 'quotes.approvals' as const]
        : event.dependencies;
      const selected = affected.filter(d =>
        d === 'quotes.approvals' ? [...state.listeners.values()].some(Boolean)
          : SIDEBAR_COUNT_DEPENDENCIES.includes(d as any));
      if (selected.length) this.queue(event.organizationId, state, selected);
      if (event.kind === 'recovery' || event.dependencies.includes('fulfillment.queue')) {
        void this.retention.refresh(event.organizationId);
      }
    });
  }
  subscribe(organizationId: string, listener: Listener, approvalsAllowed = false): () => void {
    let state = this.tenants.get(organizationId);
    if (!state) {
      state = { listeners: new Map(), counts: {}, pending: new Set(), revision: 0,
        version: 0, ready: false, failures: 0 };
      this.tenants.set(organizationId, state);
      this.retention.start(organizationId);
    }
    state.listeners.set(listener, approvalsAllowed);
    if (state.ready) notifyListener(listener, { generation: this.generation, version: state.version, kind: 'snapshot', counts: state.counts });
    else if (!state.running && !state.timer) this.queue(organizationId, state,
      [...SIDEBAR_COUNT_DEPENDENCIES, ...(approvalsAllowed ? ['quotes.approvals' as const] : [])]);
    if (approvalsAllowed && state.counts['quotes.approvals'] === undefined) {
      this.queue(organizationId, state, ['quotes.approvals']);
    }
    return () => {
      state!.listeners.delete(listener);
      if (state!.listeners.size) return;
      if (state!.timer) clearTimeout(state!.timer);
      if (state!.retry) clearTimeout(state!.retry);
      this.tenants.delete(organizationId);
      this.retention.stop(organizationId);
    };
  }
  private queue(id: string, state: Tenant, dependencies: readonly OperationalDependency[]): void {
    dependencies.forEach(d => state.pending.add(d));
    state.revision++;
    if (!state.listeners.size || state.timer || state.running) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      state.running = this.flush(id, state).finally(() => {
        state.running = undefined;
        if (state.pending.size && !state.retry && state.listeners.size && this.tenants.get(id) === state) {
          this.queue(id, state, []);
        }
      });
    }, this.debounceMs);
  }
  invalidate(organizationId: string, dependencies: readonly OperationalDependency[]): void {
    const state = this.tenants.get(organizationId);
    if (state) this.queue(organizationId, state, dependencies);
  }
  private async flush(id: string, state: Tenant): Promise<void> {
    const dependencies = [...state.pending];
    state.pending.clear();
    if (!dependencies.length || !state.listeners.size) return;
    try {
      const result = await this.calculate(id, dependencies);
      if (this.tenants.get(id) !== state || !state.listeners.size) return;
      state.counts = { ...state.counts, ...result };
      state.ready = true;
      state.failures = 0;
      const message: BadgeMessage = {
        generation: this.generation, version: ++state.version,
        kind: state.version === 1 ? 'snapshot' : 'update', counts: result,
      };
      state.listeners.forEach((_, listener) => notifyListener(listener, message));
    } catch (error) {
      console.error('[OperationalCounts] Calculation failed', { organizationId: id, error });
      dependencies.forEach(d => state.pending.add(d));
      state.listeners.forEach((_, listener) => notifyListener(listener, {
        generation: this.generation, version: state.version, kind: 'stale',
      }));
      if (state.listeners.size && this.tenants.get(id) === state) {
        const delay = Math.min(30_000, 500 * 2 ** Math.min(state.failures++, 6));
        state.retry = setTimeout(() => {
          state.retry = undefined;
          this.queue(id, state, []);
        }, delay);
      }
    }
  }
  dispose(): void {
    this.unsubscribe();
    this.retention.dispose();
    for (const state of this.tenants.values()) {
      if (state.timer) clearTimeout(state.timer);
      if (state.retry) clearTimeout(state.retry);
    }
    this.tenants.clear();
  }
  getSubscriberCount(id: string): number { return this.tenants.get(id)?.listeners.size ?? 0; }
}

export const operationalCountCoordinator = new OperationalCountCoordinator();
