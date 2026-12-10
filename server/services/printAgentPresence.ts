import type { BridgeConnectionHealth, BridgeConnectionReport } from '@shared/printBridgeConnection';

export const PRINT_AGENT_RECOVERY_INTERVAL_MS = 10 * 60_000;
const LEASE_GRACE_MS = 60_000;
const PRESENCE_FRESHNESS_MS = 90_000;

// Opt in only on a single Railway backend replica. Postgres remains the
// authority for every business API. These leases permit presence reporting only.
export function printAgentPresenceEnabled() {
  return process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED === 'true';
}

const leases = new Map<string, { until: number; health: BridgeConnectionHealth | null }>();

export function registerPrintAgentPresence(tokenHash: string, report: BridgeConnectionReport, now = Date.now()): boolean {
  leases.forEach((lease, hash) => { if (lease.until <= now) leases.delete(hash); });
  // A revoke can commit while an already authenticated heartbeat is in flight.
  if (leases.get(tokenHash)?.health === null) return false;
  const until = now - now % PRINT_AGENT_RECOVERY_INTERVAL_MS + PRINT_AGENT_RECOVERY_INTERVAL_MS + LEASE_GRACE_MS;
  leases.set(tokenHash, { until, health: { ...report, reportedAt: new Date(now).toISOString() } });
  return true;
}

export function reportPrintAgentPresence(tokenHash: string, report: BridgeConnectionReport, now = Date.now()) {
  const lease = leases.get(tokenHash);
  if (!lease || lease.until <= now) return 'renew';
  if (!lease.health) return 'revoked';
  lease.health = { ...report, reportedAt: new Date(now).toISOString() };
  return 'reported';
}

export function revokePrintAgentPresence(tokenHash: string, now = Date.now()) {
  // A tombstone also prevents a concurrently authenticated request resurrecting a lease.
  leases.set(tokenHash, { until: now + PRINT_AGENT_RECOVERY_INTERVAL_MS + LEASE_GRACE_MS, health: null });
}

export function readPrintAgentPresence(tokenHash: string | null | undefined, now = Date.now()) {
  const lease = tokenHash && printAgentPresenceEnabled() ? leases.get(tokenHash) : undefined;
  return lease && lease.until > now ? lease.health : null;
}

export function printAgentRecentlyAvailable(tokenHash: string | null | undefined, lastSeen: Date | null, now = Date.now()) {
  const presence = readPrintAgentPresence(tokenHash, now);
  if (presence) return now - Date.parse(presence.reportedAt) <= PRESENCE_FRESHNESS_MS;
  return !!lastSeen && now - lastSeen.getTime() <= PRESENCE_FRESHNESS_MS;
}
