import { z } from 'zod';
import { defineStaffRead } from './index';
import { getRuntimeEnvironmentSummary } from '../lib/runtimeEnvironment';

type BrowserRuntimeContext = { requestHost: string | null; requestOrigin: string | null };

// Only the native HTTP adapter supplies request metadata. Dispatch describes
// the server deployment, not an inferred browser location.
export function readSystemEnvironment(browser?: BrowserRuntimeContext) {
  return getRuntimeEnvironmentSummary(browser);
}

export async function readSystemStatus(browser?: BrowserRuntimeContext) {
  const { isThumbnailGenerationEnabled } = await import('../services/thumbnailGenerator');
  return { thumbnailsEnabled: isThumbnailGenerationEnabled(), environment: readSystemEnvironment(browser) };
}

const policy = { input: z.object({}).strict(), pureReadFields: {}, available: () => true, authorize: () => {} };

export const systemStatus = defineStaffRead({
  ...policy, id: 'organization.system.status',
  description: 'Read thumbnail availability and sanitized server deployment status.',
  transports: [{ method: 'GET', path: '/api/system/status' }], read: () => readSystemStatus(),
});

export const systemEnvironment = defineStaffRead({
  ...policy, id: 'organization.system.environment',
  description: 'Read server runtime, database safety warning and deployment fingerprint.',
  transports: [{ method: 'GET', path: '/api/system/environment' }], read: () => readSystemEnvironment(),
});
