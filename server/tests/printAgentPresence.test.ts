import { expect, test } from '@jest/globals';
import { getPrintAgentRecoveryIntervalSeconds, printAgentRecentlyAvailable, resolvePrintAgentHealth, readPrintAgentPresence, registerPrintAgentPresence,
  reportPrintAgentPresence, revokePrintAgentPresence } from '../services/printAgentPresence';

test('presence expiry does not extend authorization and a revocation fences in-flight registrations', () => {
  const flag = process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED;
  const interval = process.env.PRINT_AGENT_RECOVERY_INTERVAL_SECONDS;
  process.env.PRINT_AGENT_RECOVERY_INTERVAL_SECONDS = '420';
  process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED = 'true';
  const start = Math.floor(Date.parse('2026-12-10T00:00:00Z') / 420_000) * 420_000;
  const token = 'known-pair';
  const status = { state: 'connected', error: null } as const;
  const agent = {tokenHash:token,connectionHealth:{...status,reportedAt:new Date(start).toISOString(),presenceProtocol:1 as const}};
  try {
    expect(reportPrintAgentPresence(token, status, start)).toBe('renew');
    expect(registerPrintAgentPresence(token, status, start)).toBe(true);
    expect(printAgentRecentlyAvailable(agent, start + 90_001)).toBe(false);
    expect(reportPrintAgentPresence(token, status, start + 420_000)).toBe('reported');
    expect(printAgentRecentlyAvailable(agent, start + 420_001)).toBe(true);
    expect(readPrintAgentPresence('another-pair', start + 420_001)).toBeNull();
    expect(reportPrintAgentPresence(token, status, start + 480_000)).toBe('renew');

    registerPrintAgentPresence(token, status, start + 680_000);
    revokePrintAgentPresence(token, start + 680_010);
    expect(reportPrintAgentPresence(token, status, start + 680_020)).toBe('revoked');
    expect(registerPrintAgentPresence(token, status, start + 680_030)).toBe(false);
    expect(readPrintAgentPresence(token, start + 680_030)).toBeNull();
  } finally {
    if (interval === undefined) delete process.env.PRINT_AGENT_RECOVERY_INTERVAL_SECONDS;
    else process.env.PRINT_AGENT_RECOVERY_INTERVAL_SECONDS = interval;
    if (flag === undefined) delete process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED;
    else process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED = flag;
  }
});

test('invalid or excessively frequent exceptional intervals fall back to ten minutes', () => {
  for (const value of [undefined, '300', '0', 'Infinity', '360.5', '3600']) {
    expect(getPrintAgentRecoveryIntervalSeconds({ PRINT_AGENT_RECOVERY_INTERVAL_SECONDS:value })).toBe(600);
  }
  expect(getPrintAgentRecoveryIntervalSeconds({ PRINT_AGENT_RECOVERY_INTERVAL_SECONDS:'420' })).toBe(420);
});

test('a negotiated printer requires current connected presence even with a recent durable contact', () => {
  const flag = process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED;
  process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED = 'true';
  const now = Date.parse('2026-12-10T00:00:05Z');
  const lastSeenAt = new Date(now);
  const tokenHash = 'restarting-pair';
  const health = { state:'connected', error:null, reportedAt:lastSeenAt.toISOString() } as const;
  const agent = { tokenHash, lastSeenAt, connectionHealth:{...health,presenceProtocol:1 as const} };
  try {
    // A new backend has the same durable record and no in-process lease.
    expect(resolvePrintAgentHealth(agent, now)?.state).toBe('disconnected');
    expect(printAgentRecentlyAvailable(agent, now)).toBe(false);
    expect(printAgentRecentlyAvailable({lastSeenAt}, now)).toBe(true);
    expect(registerPrintAgentPresence(tokenHash, health, now)).toBe(true);
    expect(printAgentRecentlyAvailable(agent, now)).toBe(true);
    expect(reportPrintAgentPresence(tokenHash, {state:'reconnecting',error:'realtime_unavailable'}, now)).toBe('reported');
    expect(printAgentRecentlyAvailable(agent, now)).toBe(false);
    expect(printAgentRecentlyAvailable({...agent,connectionHealth:health}, now)).toBe(true);
  } finally {
    if (flag === undefined) delete process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED;
    else process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED = flag;
  }
});
