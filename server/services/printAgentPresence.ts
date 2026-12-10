import type { BridgeConnectionHealth, BridgeConnectionReport } from '@shared/printBridgeConnection';

const DEFAULT_RECOVERY_SECONDS = 600;

// The exceptional check covers an edge-triggered wake lost along with the
// backend process. Keep it beyond Neon's five-minute suspend window and
// bounded for shop print recovery.
export function getPrintAgentRecoveryIntervalSeconds(env = process.env): number {
  const seconds = Number(env.PRINT_AGENT_RECOVERY_INTERVAL_SECONDS);
  return Number.isInteger(seconds) && seconds >= 360 && seconds <= 900 ? seconds : DEFAULT_RECOVERY_SECONDS;
}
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
  const interval = getPrintAgentRecoveryIntervalSeconds() * 1000;
  const until = now - now % interval + interval + LEASE_GRACE_MS;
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
  leases.set(tokenHash, { until: now + getPrintAgentRecoveryIntervalSeconds() * 1000 + LEASE_GRACE_MS, health: null });
}

export function readPrintAgentPresence(tokenHash: string | null | undefined, now = Date.now()) {
  const lease = tokenHash && printAgentPresenceEnabled() ? leases.get(tokenHash) : undefined;
  return lease && lease.until > now ? lease.health : null;
}

type AgentPresence = {
  tokenHash?: string | null;
  connectionHealth?: BridgeConnectionHealth | null;
  lastSeenAt?: Date | null;
};

export function usesVolatilePrintPresence(health?: BridgeConnectionHealth | null) {
  return printAgentPresenceEnabled() && health?.presenceProtocol === 1;
}

export function resolvePrintAgentHealth(agent: AgentPresence, now = Date.now()) {
  if (!usesVolatilePrintPresence(agent.connectionHealth)) return agent.connectionHealth;
  // The persisted protocol is a capability marker, not a live heartbeat.
  // After backend restart, wait for an authenticated presence report.
  return readPrintAgentPresence(agent.tokenHash, now) ??
    { state: 'disconnected', error: null, reportedAt: new Date(now).toISOString() } as const;
}

export function printAgentRecentlyAvailable(agent: AgentPresence, now = Date.now()) {
  if (usesVolatilePrintPresence(agent.connectionHealth)) {
    const presence = readPrintAgentPresence(agent.tokenHash, now);
    return presence?.state === 'connected' && now - Date.parse(presence.reportedAt) <= PRESENCE_FRESHNESS_MS;
  }
  return !!agent.lastSeenAt && now - agent.lastSeenAt.getTime() <= PRESENCE_FRESHNESS_MS;
}
