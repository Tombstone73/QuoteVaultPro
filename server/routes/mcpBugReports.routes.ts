/** MCP resource server. No employee session or cookie is accepted here. */
import type { Express, Request, RequestHandler, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { storage } from "../storage";
import { getRequestOrganizationId } from "../tenantContext";
import { mayReadBugReports, readSharedBugReport } from "../services/bugReports/readSharedBugReport";
import { redactReportText } from "../lib/bugReportSharing";
import { staffOperationsFor } from '../operations';
import { LIVE_OAUTH_SCOPES, LIVE_SCOPE, type LiveReadConfig } from '../services/mcp/liveReadConfig';
import { registerNativeReadTools } from '../services/mcp/nativeReadTools';
type AssistantReadBridge = ReturnType<typeof import("../services/mcp/assistantReadBridge").createMcpAssistantReadBridge>;

const BUG_REPORT_SCOPE = "bug_reports:read";
const BUSINESS_READ_SCOPE = "business:read";
const OFFLINE_ACCESS = "offline_access";
const CONNECTOR_SCOPES = [BUG_REPORT_SCOPE, BUSINESS_READ_SCOPE, OFFLINE_ACCESS];
const ALLOWED_TOKEN_SCOPES = new Set([...CONNECTOR_SCOPES, "openid", "email", "profile"]);
export type McpConfig = {
  resource: string;
  issuer: string;
  jwks: string;
  introspection: string;
  clientId: string;
  oryApiKey: string;
};

function httpsUrl(value: string | undefined): URL | null {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && !url.username && !url.password && !url.hash ? url : null;
  } catch { return null; }
}

/** An incomplete configuration fails closed. MAIN and local builds cannot enable this route. */
export function getMcpDevConfig(env: NodeJS.ProcessEnv = process.env): McpConfig | null {
  if (env.MCP_DEV_ENABLED !== "true" || !/^(dev|development)$/i.test(env.RAILWAY_ENVIRONMENT_NAME ?? env.RAILWAY_ENVIRONMENT ?? "")) return null;
  const resource = httpsUrl(env.MCP_DEV_RESOURCE_URL);
  const issuer = httpsUrl(env.MCP_DEV_ISSUER);
  const jwks = httpsUrl(env.MCP_DEV_JWKS_URL);
  const introspection = httpsUrl(env.MCP_DEV_INTROSPECTION_URL);
  if (!resource || !issuer || !jwks || !introspection || !env.ORY_CHATGPT_CLIENT_ID?.trim() || !env.ORY_DEV_API_KEY?.trim()) return null;
  if (resource.pathname !== "/mcp" || resource.search || issuer.search || issuer.pathname !== "/" ||
      !["api-dev.printershero.com", "dev.printershero.com"].includes(resource.hostname)) return null;
  if (introspection.href !== new URL("/admin/oauth2/introspect", issuer).href ||
      jwks.href !== new URL("/.well-known/jwks.json", issuer).href) return null;
  return { resource: resource.href, issuer: env.MCP_DEV_ISSUER!.trim(), jwks: jwks.href,
    introspection: introspection.href, clientId: env.ORY_CHATGPT_CLIENT_ID.trim(), oryApiKey: env.ORY_DEV_API_KEY.trim() };
}

function authChallenge(resource: string, scope: string, error: string) {
  return `Bearer resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", resource).href}", scope="${scope} ${OFFLINE_ACCESS}", error="${error}", error_description="Connect ChatGPT to PrintersHero DEV to continue"`;
}
function scopeRequired(resource: string, scope: string) {
  return { isError: true, content: [{ type: "text" as const, text: "Additional read authorization is required." }],
    _meta: { "mcp/www_authenticate": [authChallenge(resource, scope, "insufficient_scope")] } };
}
function unauthorized(req: Request, res: import("express").Response, resource: string, error = "invalid_token") {
  console.info("[MCP auth]", error);
  const requestedScope = req.body?.params?.name === "titanos_get_bug_report" ? BUG_REPORT_SCOPE : BUSINESS_READ_SCOPE;
  const challenge = authChallenge(resource, requestedScope, error);
  res.set("WWW-Authenticate", challenge);
  if (req.body?.method === "tools/call" && (typeof req.body.id === "string" || typeof req.body.id === "number")) {
    return res.json({ jsonrpc: "2.0", id: req.body.id, result: { isError: true,
      content: [{ type: "text", text: "ChatGPT authorization is required." }],
      _meta: { "mcp/www_authenticate": [challenge] } } });
  }
  return res.status(401).json({ error });
}

// JOSE also throws for JWKS transport and provider errors. Only bearer validation
// errors should tell an OAuth client to obtain another access token.
const bearerValidationErrors = new Set([
  "ERR_JWT_EXPIRED", "ERR_JWT_CLAIM_VALIDATION_FAILED", "ERR_JWT_INVALID",
  "ERR_JWS_INVALID", "ERR_JWS_SIGNATURE_VERIFICATION_FAILED", "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JOSE_ALG_NOT_ALLOWED", "ERR_JOSE_NOT_SUPPORTED",
]);

function authUnavailable(res: import("express").Response, stage: string, status?: number) {
  console.warn("[MCP auth] unavailable", stage, status ?? "");
  return res.status(503).json({ error: "authorization_service_unavailable" });
}

export function registerMcpBugReportRoutes(app: Express, tenantContext: RequestHandler, live?: LiveReadConfig): void {
  const config = live ?? getMcpDevConfig();
  if (!config) return;
  const path = live?.path ?? '/mcp';
  const metadataPath = `/.well-known/oauth-protected-resource${path}`;
  const allowedTokenScopes = live ? new Set<string>(LIVE_OAUTH_SCOPES) : ALLOWED_TOKEN_SCOPES;
  const keySet = createRemoteJWKSet(new URL(config.jwks));
  let readBridgePromise: Promise<AssistantReadBridge> | undefined;
  const readBridge = () => readBridgePromise ??= import("../services/mcp/assistantReadBridge")
    .then((module) => module.createMcpAssistantReadBridge(undefined, staffOperationsFor(app)))
    .catch((error) => { readBridgePromise = undefined; throw error; });
  const correctHost = (req: Request) => !live || req.get('host')?.toLowerCase() === new URL(live.apiOrigin).host;
  const denyBearer = (req: Request, res: import('express').Response, error = 'invalid_token') => {
    if (!live) return unauthorized(req, res, config.resource, error);
    const insufficient = error === 'insufficient_scope';
    res.set('WWW-Authenticate', `Bearer resource_metadata="${live.apiOrigin + metadataPath}", scope="${LIVE_SCOPE}", error="${error}"`);
    return res.status(insufficient ? 403 : 401).json({ error });
  };
  app.get(live ? metadataPath : [metadataPath, "/.well-known/oauth-protected-resource"], (req, res) => {
    if (!correctHost(req)) return res.sendStatus(404);
    res.set("Cache-Control", "no-store").json({ resource: config.resource,
      authorization_servers: [config.issuer], scopes_supported: live ? [LIVE_SCOPE] : CONNECTOR_SCOPES, bearer_methods_supported: ["header"] });
  });

  const bearerAuth: RequestHandler = async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (req.headers.cookie || req.headers["x-organization-id"]) return denyBearer(req, res);
    const match = /^Bearer ([A-Za-z0-9._~+\/-]+={0,2})$/.exec(req.get("authorization") ?? "");
    if (!match) return denyBearer(req, res);
    let stage = "jwks";
    try {
      const { payload } = await jwtVerify(match[1], keySet, { issuer: config.issuer, audience: config.resource, algorithms: ["RS256", "ES256"] });
      const signedExtra = payload.ext && typeof payload.ext === "object" && !Array.isArray(payload.ext)
        ? payload.ext as Record<string, unknown> : null;
      const userId = payload.ph_user_id ?? signedExtra?.ph_user_id;
      const orgId = payload.ph_org_id ?? signedExtra?.ph_org_id;
      const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : Array.isArray(payload.scp) ? payload.scp : [];
      const signedAudiences = Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === "string" ? [payload.aud] : [];
      if (!payload.sub || payload.sub !== userId || typeof payload.exp !== "number" || payload.exp <= Date.now() / 1000 ||
          typeof userId !== "string" || !userId || typeof orgId !== "string" || !orgId ||
          (payload.ph_user_id !== undefined && signedExtra?.ph_user_id !== undefined && payload.ph_user_id !== signedExtra.ph_user_id) ||
          (payload.ph_org_id !== undefined && signedExtra?.ph_org_id !== undefined && payload.ph_org_id !== signedExtra.ph_org_id) ||
          (!live && !scopes.some((scope) => scope === BUG_REPORT_SCOPE || scope === BUSINESS_READ_SCOPE)) ||
          scopes.some((scope) => !allowedTokenScopes.has(scope)) ||
          signedAudiences.length !== 1 || signedAudiences[0] !== config.resource) {
        return denyBearer(req, res, live ? "invalid_token" : "insufficient_scope");
      }
      // Ory Network's admin introspection uses a project API key, not public-client Basic auth.
      // Check every call so provider revocation takes effect without a local token cache.
      stage = "introspection";
      const check = await fetch(config.introspection, { method: "POST",
        headers: { Authorization: `Bearer ${config.oryApiKey}`,
          "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: match[1] }),
        signal: AbortSignal.timeout(5000) });
      if (!check.ok) return authUnavailable(res, stage, check.status);
      const active = await check.json() as Record<string, unknown>;
      if (typeof active?.active !== "boolean") return authUnavailable(res, stage);
      const extra = active.ext && typeof active.ext === "object" && !Array.isArray(active.ext)
        ? active.ext as Record<string, unknown> : null;
      const audiences = Array.isArray(active.aud) ? active.aud : typeof active.aud === "string" ? [active.aud] : [];
      const activeScopes = typeof active.scope === "string" ? active.scope.split(/\s+/).filter(Boolean) : [];
      if (active.active !== true || active.sub !== payload.sub || active.sub !== userId ||
          extra?.ph_user_id !== userId || extra?.ph_org_id !== orgId ||
          audiences.length !== 1 || audiences[0] !== config.resource ||
          payload.client_id !== config.clientId || active.client_id !== config.clientId ||
          active.exp !== payload.exp || active.exp <= Date.now() / 1000 ||
          activeScopes.length !== scopes.length || activeScopes.some((scope) => !scopes.includes(scope)) ||
          (!live && !activeScopes.some((scope) => scope === BUG_REPORT_SCOPE || scope === BUSINESS_READ_SCOPE))) return denyBearer(req, res);
      if (live && !activeScopes.includes(LIVE_SCOPE)) return denyBearer(req, res, 'insufficient_scope');
      stage = "staff_lookup";
      const user = await storage.getUser(userId);
      if (!user || user.accountType === "PORTAL_CUSTOMER" || user.mustSetPassword) {
        console.info("[MCP auth] staff_access_denied");
        return res.status(403).json({ error: "forbidden" });
      }
      console.info("[MCP auth] bearer_accepted");
      req.user = user as typeof req.user;
      res.locals.mcpScopes = activeScopes;
      req.headers["x-organization-id"] = orgId; // Canonical tenantContext rechecks current membership and org state.
      return next();
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (stage === "jwks" && typeof code === "string" && bearerValidationErrors.has(code)) {
        if (code === "ERR_JWT_EXPIRED") console.info("[MCP auth] access_expired");
        return denyBearer(req, res);
      }
      return authUnavailable(res, stage);
    }
  };

  const discoveryMethods = new Set(["initialize", "notifications/initialized", "tools/list", "ping"]);
  const isDiscovery = (req: Request) => req.method === "POST" && discoveryMethods.has(req.body?.method);
  const authIfTool: RequestHandler = (req, res, next) => {
    if (!correctHost(req)) return res.sendStatus(404);
    if (req.method !== "POST") return res.status(405).set("Allow", "POST").json({ error: "method_not_allowed" });
    if (isDiscovery(req)) return next();
    return bearerAuth(req, res, next);
  };
  const tenantIfTool: RequestHandler = (req, res, next) => isDiscovery(req) ? next() : tenantContext(req, res, next);

  const registerDevTools = (server: McpServer, req: Request, res: Response) => {
    server.registerTool("titanos_get_bug_report", {
      title: "Get TitanOS bug report", description: "Read one bug report by reference number in your authorized organization. Screenshots are omitted.",
      inputSchema: { reference: z.string().regex(/^[A-Z]-\d{4,8}$/).max(16) },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: [BUG_REPORT_SCOPE] }] },
    }, async ({ reference }) => {
      if (!(res.locals.mcpScopes as string[] | undefined)?.includes(BUG_REPORT_SCOPE)) return scopeRequired(config.resource, BUG_REPORT_SCOPE);
      try {
        const shared = await readSharedBugReport(getRequestOrganizationId(req), { referenceNumber: reference });
        if (!shared) return { isError: true, content: [{ type: "text", text: "Bug report not found in your organization." }] };
        const report = shared.report;
        const data = {
          reference: report.referenceNumber, title: redactReportText(report.title).slice(0, 200),
          type: report.type, severity: report.severity, status: report.status,
          submittedAt: report.createdAt?.toISOString() ?? null,
          description: redactReportText(report.description).slice(0, 5000),
          notes: shared.notes.slice(0, 20).map((note) => ({ createdAt: note.createdAt?.toISOString() ?? null,
            text: redactReportText(note.note).slice(0, 2000) })),
          generatedReview: shared.currentReview ? {
            label: "Generated analysis; verify independently",
            status: shared.currentReview.status,
            summary: redactReportText(shared.currentReview.summary).slice(0, 3000),
          } : null,
          omittedNotes: Math.max(0, shared.notes.length - 20), screenshotsOmitted: true,
        };
        return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
      } catch {
        console.error("[MCP] Bug-report read failed");
        return { isError: true, content: [{ type: "text", text: "Bug report could not be retrieved." }] };
      }
    });
    server.registerTool("titanos_discover_reads", {
      title: "Discover PrintersHero reads", description: "Find authorized native read capabilities, their argument schemas, and available investigation resource types. Results are paginated.",
      inputSchema: { query: z.string().max(80).optional(), offset: z.number().int().min(0).max(10000).optional(),
        limit: z.number().int().min(1).max(30).optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: [BUSINESS_READ_SCOPE] }] },
    }, async ({ query, offset, limit }) => {
      if (!(res.locals.mcpScopes as string[] | undefined)?.includes(BUSINESS_READ_SCOPE)) return scopeRequired(config.resource, BUSINESS_READ_SCOPE);
      try {
        const user = req.user as { id: string; email?: string | null };
        const data = (await readBridge()).discover({ userId: user.id, email: user.email ?? null,
          organizationId: getRequestOrganizationId(req), organizationRole: req.orgRole }, query, offset, limit);
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
      } catch {
        console.error("[MCP] Native read discovery unavailable");
        return { isError: true, content: [{ type: "text" as const, text: "Read discovery is unavailable." }] };
      }
    });
    server.registerTool("titanos_read", {
      title: "Read PrintersHero capability", description: "Invoke one discovered native read capability with its declared arguments. Only registered read tools can execute; writes and page-context operations are unavailable.",
      inputSchema: { name: z.string().min(1).max(100), arguments: z.record(z.unknown()).default({}) },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: [BUSINESS_READ_SCOPE] }] },
    }, async ({ name, arguments: args }) => {
      if (!(res.locals.mcpScopes as string[] | undefined)?.includes(BUSINESS_READ_SCOPE)) return scopeRequired(config.resource, BUSINESS_READ_SCOPE);
      if (JSON.stringify(args).length > 12_000) return { isError: true,
        content: [{ type: "text" as const, text: "Read arguments exceed the request limit." }] };
      try {
        const user = req.user as { id: string; email?: string | null };
        const data = await (await readBridge()).read({ userId: user.id, email: user.email ?? null,
          organizationId: getRequestOrganizationId(req), organizationRole: req.orgRole }, name, args);
        const serialized = JSON.stringify(data);
        if (serialized.length > 200_000) return { isError: true, content: [{ type: "text" as const, text: "Read result exceeds the MCP response limit." }] };
        return { isError: data.status !== "succeeded" && data.status !== "partial" && data.status !== "not_found",
          content: [{ type: "text" as const, text: serialized }], structuredContent: data };
      } catch {
        console.error("[MCP] Native read unavailable");
        return { isError: true, content: [{ type: "text" as const, text: "Read could not be completed." }] };
      }
    });
  };
  app.all(path, authIfTool, tenantIfTool, async (req: Request, res) => {
    if (!isDiscovery(req) && !mayReadBugReports(req.orgRole)) return res.status(403).json({ error: "forbidden" });
    const server = new McpServer({ name: live?.name ?? "TitanOS DEV", version: "1.0.0" });
    if (live) registerNativeReadTools(server, staffOperationsFor(app), req, live);
    else registerDevTools(server, req, res);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      console.error("[MCP] Request failed");
      if (!res.headersSent) res.status(500).json({ error: "mcp_error" });
    } finally {
      await transport.close();
      await server.close();
    }
  });
}
