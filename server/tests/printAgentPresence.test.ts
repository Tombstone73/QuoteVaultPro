import { expect, test } from '@jest/globals';
import { printAgentRecentlyAvailable, readPrintAgentPresence, registerPrintAgentPresence,
  reportPrintAgentPresence, revokePrintAgentPresence } from '../services/printAgentPresence';

test('presence expiry does not extend authorization and a revocation fences in-flight registrations', () => {
  const flag = process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED;
  process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED = 'true';
  const start = Date.parse('2026-12-10T00:00:00Z');
  const token = 'known-pair';
  const status = { state: 'connected', error: null } as const;
  try {
    expect(reportPrintAgentPresence(token, status, start)).toBe('renew');
    expect(registerPrintAgentPresence(token, status, start)).toBe(true);
    expect(printAgentRecentlyAvailable(token, null, start + 90_001)).toBe(false);
    expect(reportPrintAgentPresence(token, status, start + 600_000)).toBe('reported');
    expect(printAgentRecentlyAvailable(token, null, start + 600_001)).toBe(true);
    expect(readPrintAgentPresence('another-pair', start + 600_001)).toBeNull();
    expect(reportPrintAgentPresence(token, status, start + 660_000)).toBe('renew');

    registerPrintAgentPresence(token, status, start + 680_000);
    revokePrintAgentPresence(token, start + 680_010);
    expect(reportPrintAgentPresence(token, status, start + 680_020)).toBe('revoked');
    expect(registerPrintAgentPresence(token, status, start + 680_030)).toBe(false);
    expect(readPrintAgentPresence(token, start + 680_030)).toBeNull();
  } finally {
    if (flag === undefined) delete process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED;
    else process.env.PRINT_AGENT_VOLATILE_PRESENCE_ENABLED = flag;
  }
});
