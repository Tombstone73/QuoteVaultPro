import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Request } from 'express';
import { z } from 'zod';
import { StaffInputValidationError, StaffOperationError, type StaffOperationRegistry } from '../../operations';
import { redactReportText } from '../../lib/bugReportSharing';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { LIVE_SCOPE, type LiveReadConfig } from './liveReadConfig';

const operation = z.string().min(1).max(128).regex(/^[a-z][a-zA-Z0-9_.-]*$/);
const metadata = {
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { securitySchemes: [{ type: 'oauth2', scopes: [LIVE_SCOPE] }] },
};

function payload(data: Record<string, unknown>) {
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized) > 100_000) return unavailable('Result exceeds the response limit. Narrow the filters or page size.');
  return { content: [{ type: 'text' as const, text: serialized }], structuredContent: data };
}

function unavailable(reason = 'Read capability unavailable.') {
  return { isError: true, content: [{ type: 'text' as const, text: reason }] };
}

// Defense in depth for already reviewed DTOs. Never serialize non-JSON
// objects, signed links or credential-shaped fields into the connector.
const privateField = /^(?:proto|constructor|prototype|authorization|token|apikey|.*(?:password|passphrase|secret|accesstoken|refreshtoken|authtoken|sessiontoken|bearertoken|downloadtoken|uploadtoken|previewtoken|pairingtoken|publictoken|oauthtoken|signedurl|signedhref|storagekey|storagepath|objectkey|objectpath|credentials?|accountnumber|routingnumber|cardnumber))$/i;
const privateString = /^(?:data:|file:|s3:|blob:|\\\\|[a-z]:[\\/])|\/storage\/v1\/object\/sign\/|[?&](?:x-amz-[^=]+|sig|signature|token|access_token|key-pair-id|x-goog-signature)=/i;

function safeOutput(root: unknown): unknown {
  let nodes = 15_000;
  let bytes = 100_000;
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') bytes -= Buffer.byteLength(value);
    if (--nodes < 0 || bytes < 0 || depth > 30) throw new StaffOperationError(413, 'Result exceeds the response limit.');
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return privateString.test(value) ? '[private value omitted]' : redactReportText(value);
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(item => walk(item, depth + 1));
    if (typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      throw new StaffOperationError(422, 'An external read must return JSON data.');
    }
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !privateField.test(key.replace(/[_-]/g, '')))
      .map(([key, item]) => [key, walk(item, depth + 1)]));
  };
  return walk(root, 0);
}

export function registerNativeReadTools(server: McpServer, registry: StaffOperationRegistry, req: Request, profile: LiveReadConfig) {
  const identity = () => {
    const user = req.user as { id?: string } | undefined;
    const authority = resolveOrganizationRoleAuthority(req.orgRole);
    if (!user?.id || !req.organizationId || !authority.role || !authority.grants.includes('assistant.internal_staff')) {
      throw new StaffOperationError(403, 'Staff organization context required');
    }
    return { userId: user.id, organizationId: req.organizationId, organizationRole: authority.role, permissions: authority.grants };
  };
  const isReleased = (name: string) => registry.mcpReadDisposition(name) === 'available';
  server.registerTool('ph_discover_reads', {
    ...metadata,
    description: 'Find authorized PrintersHero business reads. Search by topic, then inspect the operation for its exact input contract.',
    inputSchema: { query: z.string().max(80).optional(), offset: z.number().int().min(0).max(10000).default(0),
      limit: z.number().int().min(1).max(30).default(20) },
  }, async ({ query, offset, limit }) => {
    try {
      const actor = identity();
      const { page, total } = await registry.discoverPage(actor, { mcp: true, query, offset, limit, compact: true });
      return payload({ operations: page, total, nextOffset: offset + limit < total ? offset + limit : null });
    } catch { return unavailable('Read discovery is unavailable.'); }
  });
  server.registerTool('ph_inspect_read', {
    ...metadata,
    description: 'Inspect an authorized read operation and its input schema.',
    inputSchema: { name: operation },
  }, async ({ name }) => {
    if (!isReleased(name)) return unavailable();
    try {
      // Discovery supplies the exact dispatch schema without invoking dynamic
      // choices that are only used by the internal assistant.
      const { page } = await registry.discoverPage(identity(), { mcp: true, ids: [name], limit: 1 });
      return page[0] ? payload({ operation: page[0] }) : unavailable();
    } catch { return unavailable(); }
  });
  server.registerTool('ph_read', {
    ...metadata,
    description: 'Run one authorized PrintersHero read using its inspected input schema.',
    inputSchema: { name: operation, arguments: z.record(z.unknown()).default({}) },
  }, async ({ name, arguments: args }) => {
    if (!isReleased(name)) return unavailable();
    if (Buffer.byteLength(JSON.stringify(args)) > 12_000) return unavailable('Read arguments exceed the request limit.');
    try {
      const actor = identity();
      const { data, record, links } = await registry.readForMcp(name, actor, args);
      const sourceLinks = (record ? [record] : links ?? []).filter(link =>
        link.href.startsWith('/') && !link.href.startsWith('//') && !/[\\?#]/.test(link.href))
        .map(link => ({ ...link, href: profile.webOrigin + link.href }));
      const result = payload({ status: data == null ? 'not_found' : 'succeeded', data: safeOutput(data ?? null), sourceLinks: safeOutput(sourceLinks) });
      console.info('[PH V3 read]', { profile: profile.name, capability: name, userId: actor.userId,
        organizationId: actor.organizationId, status: 'isError' in result ? 'size_limit' : data == null ? 'not_found' : 'completed' });
      return result;
    } catch (error) {
      if (error instanceof StaffInputValidationError) {
        return { ...payload({ status: 'invalid_arguments', issues: error.issues }), isError: true };
      }
      if (error instanceof StaffOperationError && error.status === 413) return unavailable('Result exceeds the response limit. Narrow the filters or page size.');
      console.info('[PH V3 read]', { profile: profile.name, capability: name, status: 'unavailable' });
      return unavailable();
    }
  });
}
