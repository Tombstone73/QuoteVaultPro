import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { StaffOperationError, type StaffOperationActor } from './index';

const secret = randomBytes(32);
export const privateRevision = (data: unknown) => createHmac('sha256', secret).update(JSON.stringify(data)).digest('hex');
export const capturedSettingsInput = z.object({ handle: z.string().uuid() }).strict();
const unavailable = () => new StaffOperationError(404, 'Captured settings input unavailable.');

// Process-local like the native storage capture. Restart/expiry requires recapture;
// handles never carry the payload, and cannot be retargeted to another action.
export function settingsCapture<T>(authorized: (a: StaffOperationActor) => boolean = a => ['admin','owner'].includes(a.organizationRole ?? '')) {
  const entries = new Map<string, { user: string; org: string; value: T; expires: number; timer: NodeJS.Timeout }>();
  function discard(handle: string) { const entry = entries.get(handle); if (entry) clearTimeout(entry.timer); entries.delete(handle); }
  return {
    capture(a: StaffOperationActor, value: T) {
      if (!a.userId || !a.organizationId || !authorized(a)) throw unavailable();
      if (Buffer.byteLength(JSON.stringify(value)) > 128 * 1024) throw new StaffOperationError(413, 'Settings input too large.');
      if (entries.size >= 512) throw new StaffOperationError(429, 'Capture capacity reached.');
      const handle = randomUUID(), ttl = 600_000;
      entries.set(handle, { user: a.userId, org: a.organizationId, value: structuredClone(value), expires: Date.now() + ttl, timer: setTimeout(() => discard(handle), ttl).unref() });
      return { handle };
    },
    resolve(a: StaffOperationActor, handle: string, consume = false) {
      const entry = entries.get(handle);
      if (!entry || entry.user !== a.userId || entry.org !== a.organizationId || entry.expires <= Date.now() || !authorized(a)) throw unavailable();
      if (consume) discard(handle);
      return entry.value;
    }, discard,
  };
}
export function settingsReceiptOwner(a: StaffOperationActor, _i: unknown, _tx: unknown, details: Readonly<Record<string,unknown>>) {
  if (details.ownerId !== a.userId || details.organizationId !== a.organizationId) throw unavailable();
}
