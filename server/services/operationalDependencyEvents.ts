import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export type OperationalDependency =
  | 'orders.open' | 'inbound.queue' | 'design.queue' | 'proofing.queue'
  | 'prepress.queue' | 'production.overview' | 'production.flatbed'
  | 'production.roll' | 'fulfillment.queue' | 'invoices.ready'
  | 'invoices.pendingSend' | 'invoices.unpaid' | 'quotes.approvals';

export type OperationalEventOrigin = 'staff' | 'portal' | 'integration' | 'worker' | 'system';

export interface OperationalDependencyEvent {
  id: string;
  organizationId: string;
  dependencies: readonly OperationalDependency[];
  entityIds: readonly string[];
  origin: OperationalEventOrigin;
  correlationId?: string;
  /** Monotonic only within this process. Not a durable database version. */
  sequence: number;
  occurredAt: string;
  /** Rare organization-wide committed reset. Consumers obtain one authoritative snapshot. */
  kind?: 'dependencies' | 'recovery';
  /** Changed pickup or shipped clock anchors for a future targeted retention scheduler. Null clears an anchor. */
  retentionChanges?: readonly OperationalRetentionChange[];
}

export type OperationalRetentionChange = {
  kind: 'pickup' | 'shipped'; entityId: string; effectiveAt: string | null;
};

export type OperationalEventSubscriber = (event: OperationalDependencyEvent) => void | Promise<void>;
export interface OperationalEventPublisher {
  publish(event: OperationalDependencyEvent): void | Promise<void>;
  subscribe(subscriber: OperationalEventSubscriber): () => void;
}

export class InProcessOperationalEventPublisher implements OperationalEventPublisher {
  private readonly subscribers = new Set<OperationalEventSubscriber>();

  subscribe(subscriber: OperationalEventSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => { this.subscribers.delete(subscriber); };
  }

  publish(event: OperationalDependencyEvent): void {
    this.subscribers.forEach((subscriber) => {
      try {
        Promise.resolve(subscriber(event)).catch((error) => {
          console.error('[OperationalEvents] Subscriber failed', { eventId: event.id, error });
        });
      } catch (error) {
        console.error('[OperationalEvents] Subscriber failed', { eventId: event.id, error });
      }
    });
  }
}

let publisher: OperationalEventPublisher = new InProcessOperationalEventPublisher();
let sequence = 0;
type Pending = { dependencies: Set<OperationalDependency>; entityIds: Set<string>; origin: OperationalEventOrigin;
  correlationId?: string; retentionChanges: Map<string, OperationalRetentionChange>; recovery?: boolean };
type Scope = Map<string, Pending>;
const scopes = new AsyncLocalStorage<Scope>();
const afterCommit = new WeakMap<Scope, Array<() => Promise<void>>>();

/** Queue internal follow-up only. External delivery requires a durable outbox. */
export function afterOperationalCommit(work: () => Promise<void>): void {
  const scope = scopes.getStore();
  if (!scope) throw new Error('Post-commit work requires a commit scope');
  const tasks = afterCommit.get(scope) ?? [];
  tasks.push(work);
  afterCommit.set(scope, tasks);
}
const scopeOrigins = new WeakMap<Scope, OperationalEventOrigin>();

/** Call only from a committed mutation scope. Never from reads or generic ORM writes. */
export function recordOperationalDependency(input: {
  organizationId: string; dependencies: readonly OperationalDependency[];
  entityId?: string; origin: OperationalEventOrigin; correlationId?: string;
  retentionChange?: OperationalRetentionChange;
}): void {
  if (!input.dependencies.length) return;
  const scope = scopes.getStore();
  if (!scope) throw new Error('Operational dependency recorded outside a commit scope');
  const pending = scope.get(input.organizationId) ?? {
    dependencies: new Set<OperationalDependency>(), entityIds: new Set<string>(),
    origin: scopeOrigins.get(scope) ?? input.origin, correlationId: input.correlationId,
    retentionChanges: new Map<string, OperationalRetentionChange>(),
  };
  input.dependencies.forEach((dependency) => pending.dependencies.add(dependency));
  if (input.entityId) pending.entityIds.add(input.entityId);
  if (input.retentionChange) pending.retentionChanges.set(`${input.retentionChange.kind}:${input.retentionChange.entityId}`, input.retentionChange);
  scope.set(input.organizationId, pending);
}

export function hasOperationalEventScope(): boolean { return Boolean(scopes.getStore()); }

export function recordOperationalRecovery(organizationId: string): void {
  const scope = scopes.getStore();
  if (!scope) throw new Error('Operational recovery recorded outside a commit scope');
  const pending = scope.get(organizationId) ?? {
    dependencies: new Set<OperationalDependency>(), entityIds: new Set<string>(),
    origin: scopeOrigins.get(scope) ?? 'system',
    retentionChanges: new Map<string, OperationalRetentionChange>(),
  };
  pending.recovery = true;
  scope.set(organizationId, pending);
}

function mergePending(from: Scope, into: Scope): void {
  from.forEach((entry, organizationId) => {
    const parent = into.get(organizationId) ?? {
      dependencies: new Set<OperationalDependency>(), entityIds: new Set<string>(),
      origin: entry.origin, correlationId: entry.correlationId,
      retentionChanges: new Map<string, OperationalRetentionChange>(),
    };
    entry.dependencies.forEach((dependency) => parent.dependencies.add(dependency));
    entry.entityIds.forEach((entityId) => parent.entityIds.add(entityId));
    entry.retentionChanges.forEach((change, key) => parent.retentionChanges.set(key, change));
    parent.recovery ||= entry.recovery;
    into.set(organizationId, parent);
  });
}

/** Wrap the complete outer business operation, including its transaction commit. */
export async function withOperationalEventScope<T>(work: () => Promise<T>, options?: { origin?: OperationalEventOrigin }): Promise<T> {
  const parent = scopes.getStore();
  const pending: Scope = new Map();
  const inheritedOrigin = parent ? scopeOrigins.get(parent) : undefined;
  if (options?.origin ?? inheritedOrigin) scopeOrigins.set(pending, (options?.origin ?? inheritedOrigin)!);
  return scopes.run(pending, async () => {
    const result = await work();
    if (parent) {
      mergePending(pending, parent);
      if (afterCommit.has(pending)) afterCommit.set(parent, [...afterCommit.get(parent) ?? [], ...afterCommit.get(pending)!]);
      return result;
    }
    pending.forEach((entry, organizationId) => {
      const event: OperationalDependencyEvent = {
        id: randomUUID(), organizationId, dependencies: Array.from(entry.dependencies).sort(),
        entityIds: Array.from(entry.entityIds).sort(), origin: entry.origin,
        correlationId: entry.correlationId, sequence: ++sequence, occurredAt: new Date().toISOString(),
        kind: entry.recovery ? 'recovery' : 'dependencies',
        ...(entry.retentionChanges.size ? { retentionChanges: Array.from(entry.retentionChanges.values()) } : {}),
      };
      try {
        void Promise.resolve(publisher.publish(event)).catch((error) => {
          console.error('[OperationalEvents] Publisher failed after commit', { eventId: event.id, error });
        });
      } catch (error) {
        console.error('[OperationalEvents] Publisher failed after commit', { eventId: event.id, error });
      }
    });
    // Start follow-up transactions outside the completed scope so their events
    // publish after their own commit, not into an already flushed parent.
    for (const task of afterCommit.get(pending) ?? []) await scopes.exit(task);
    return result;
  });
}

export function subscribeToOperationalEvents(subscriber: OperationalEventSubscriber): () => void {
  return publisher.subscribe(subscriber);
}

/** For a future shared transport and isolated tests. Replace only at process bootstrap. */
export function setOperationalEventPublisher(next: OperationalEventPublisher): void { publisher = next; }
