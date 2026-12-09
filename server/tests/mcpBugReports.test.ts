import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import express from "express";
import request from "supertest";
import { createServer, type Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const getUser = jest.fn<(...args: any[]) => Promise<any>>();
const readSharedBugReport = jest.fn<(...args: any[]) => Promise<any>>();
const jwtVerify = jest.fn<(...args: any[]) => Promise<any>>();
let orgRole = "admin";
let active = true;
let introspectedOrg = "org_1";
let tokenScope = "bug_reports:read";
let expiresAt: number;
const originalFetch = globalThis.fetch;

jest.unstable_mockModule("../storage", () => ({ storage: { getUser } }));
jest.unstable_mockModule("../tenantContext", () => ({ getRequestOrganizationId: (req: { organizationId: string }) => req.organizationId }));
jest.unstable_mockModule("../services/bugReports/readSharedBugReport", () => ({
  readSharedBugReport,
  mayReadBugReports: (role: string) => role === "admin" || role === "owner",
}));
jest.unstable_mockModule("jose", () => ({ createRemoteJWKSet: () => ({}), jwtVerify }));
const discoverReads = jest.fn<(...args: any[]) => any>();
const invokeRead = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule("../services/mcp/assistantReadBridge", () => ({
  createMcpAssistantReadBridge: () => ({ discover: discoverReads, read: invokeRead }),
}));

let registerMcpBugReportRoutes: typeof import("../routes/mcpBugReports.routes").registerMcpBugReportRoutes;
let getMcpDevConfig: typeof import("../routes/mcpBugReports.routes").getMcpDevConfig;
let app: express.Express;
let server: Server;
let baseUrl: string;
const token = "test.jwt.token";
const audience = "https://api-dev.printershero.com/mcp";

beforeAll(async () => {
  ({ registerMcpBugReportRoutes, getMcpDevConfig } = await import("../routes/mcpBugReports.routes"));
  Object.assign(process.env, {
    MCP_DEV_ENABLED: "true", RAILWAY_ENVIRONMENT_NAME: "dev",
    MCP_DEV_RESOURCE_URL: "https://api-dev.printershero.com/mcp",
    MCP_DEV_ISSUER: "https://identity.example.com",
    MCP_DEV_JWKS_URL: "https://identity.example.com/.well-known/jwks.json",
    MCP_DEV_INTROSPECTION_URL: "https://identity.example.com/admin/oauth2/introspect",
    ORY_CHATGPT_CLIENT_ID: "chatgpt-test", ORY_DEV_API_KEY: "test-only-project-key",
  });
  app = express();
  app.use(express.json());
  registerMcpBugReportRoutes(app, (req, res, next) => {
    if (req.headers["x-organization-id"] !== "org_1") return res.status(403).json({ error: "no_membership" });
    req.organizationId = "org_1";
    req.orgRole = orgRole;
    next();
  });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  jest.clearAllMocks();
  orgRole = "admin";
  active = true;
  introspectedOrg = "org_1";
  tokenScope = "bug_reports:read";
  expiresAt = Math.floor(Date.now() / 1000) + 300;
  getUser.mockResolvedValue({ id: "user_1", accountType: "INTERNAL_USER", mustSetPassword: false });
  jwtVerify.mockImplementation(async () => ({ payload: { sub: "user_1", ph_user_id: "user_1", ph_org_id: "org_1", aud: audience,
    client_id: "chatgpt-test", scope: tokenScope, exp: expiresAt } }));
  discoverReads.mockReturnValue({ capabilities: [{ name: "orders.search", inputSchema: { type: "object" } }], total: 1, nextOffset: null, resourceTypes: ["order"] });
  invokeRead.mockResolvedValue({ status: "succeeded", result: { status: "succeeded", data: { orders: [] } } });
  readSharedBugReport.mockResolvedValue({
    report: { referenceNumber: "F-0020", title: "Broken token=secret123", type: "feature", severity: "medium",
      status: "open", createdAt: new Date("2026-12-03T12:00:00Z"), description: "Bearer abc.secret123" },
    notes: [{ note: "password=hunter2", createdAt: new Date("2026-12-03T12:01:00Z") }],
    currentReview: { status: "completed", summary: "Likely cause" },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "https://identity.example.com/admin/oauth2/introspect") {
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer test-only-project-key");
      expect((init?.body as URLSearchParams)?.get("token")).toBe(token);
      return new Response(JSON.stringify({ active, sub: "user_1", client_id: "chatgpt-test", aud: ["https://api-dev.printershero.com/mcp"],
        ext: { ph_user_id: "user_1", ph_org_id: introspectedOrg }, scope: tokenScope,
        exp: expiresAt }), { status: 200 });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
});

describe("DEV MCP resource server", () => {
  it("stays absent when disabled, incomplete, or configured for MAIN", () => {
    expect(getMcpDevConfig({ MCP_DEV_ENABLED: "false" } as NodeJS.ProcessEnv)).toBeNull();
    expect(getMcpDevConfig({ ...process.env, RAILWAY_ENVIRONMENT_NAME: "production" })).toBeNull();
    expect(getMcpDevConfig({ ...process.env, MCP_DEV_RESOURCE_URL: "https://api.printershero.com/mcp" })).toBeNull();
    expect(getMcpDevConfig({ ...process.env, ORY_DEV_API_KEY: "" })).toBeNull();
    expect(getMcpDevConfig({ ...process.env, MCP_DEV_INTROSPECTION_URL: "https://identity.example.com/oauth2/introspect" })).toBeNull();
  });

  it("advertises protected resource metadata but rejects sessions and missing bearer tokens", async () => {
    const metadata = await request(app).get("/.well-known/oauth-protected-resource/mcp");
    expect(metadata.body.scopes_supported).toEqual(["bug_reports:read", "business:read", "offline_access"]);
    expect((await request(app).get("/.well-known/oauth-protected-resource")).body).toEqual(metadata.body);
    expect(metadata.body.authorization_servers).toEqual(["https://identity.example.com"]);
    const missing = await request(app).post("/mcp").send({});
    expect(missing.status).toBe(401);
    expect(missing.headers["www-authenticate"]).toContain('scope="business:read offline_access"');
    expect((await request(app).post("/mcp").set("Cookie", "connect.sid=abc").set("Authorization", `Bearer ${token}`).send({})).status).toBe(401);
    expect(readSharedBugReport).not.toHaveBeenCalled();
  });

  it("uses a real MCP client for discovery and an org-scoped, redacted read", async () => {
    const client = new Client({ name: "mcp-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(["titanos_get_bug_report", "titanos_discover_reads", "titanos_read"]);
      expect(listed.tools[0]._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["bug_reports:read"] }]);
      const result = await client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "F-0020" } });
      const serialized = JSON.stringify(result);
      expect(serialized).toContain("F-0020");
      expect(serialized).toContain("Generated analysis; verify independently");
      expect(serialized).not.toContain("secret123");
      expect(serialized).not.toContain("hunter2");
      expect(readSharedBugReport).toHaveBeenCalledWith("org_1", { referenceNumber: "F-0020" });
      readSharedBugReport.mockClear();
      const malformed = await client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "../../F-0020" } });
      expect(malformed.isError).toBe(true);
      expect(readSharedBugReport).not.toHaveBeenCalled();
      readSharedBugReport.mockResolvedValue(null);
      const missing = await client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "F-9999" } });
      expect(missing.isError).toBe(true);
      readSharedBugReport.mockRejectedValue(new Error("private SQL error"));
      const failed = await client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "F-0020" } });
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed)).not.toContain("private SQL error");
    } finally { await client.close(); }
  });

  it("requires a separate business read scope for discovery and native reads", async () => {
    const client = new Client({ name: "business-read-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    try {
      await client.connect(transport);
      const denied = await client.callTool({ name: "titanos_discover_reads", arguments: {} });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied._meta)).toContain("business:read");
      expect(discoverReads).not.toHaveBeenCalled();
      tokenScope = "business:read";
      const discovery = await client.callTool({ name: "titanos_discover_reads", arguments: { query: "orders", offset: 0, limit: 10 } });
      expect(discovery.isError).not.toBe(true);
      expect(discoverReads).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org_1", organizationRole: "admin" }), "orders", 0, 10);
      const read = await client.callTool({ name: "titanos_read", arguments: { name: "orders.search", arguments: { status: "open" } } });
      expect(read.isError).not.toBe(true);
      expect(invokeRead).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org_1" }), "orders.search", { status: "open" });
      const bug = await client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "F-0020" } });
      expect(bug.isError).toBe(true);
    } finally { await client.close(); }
  });

  it("lets an anonymous MCP client discover the OAuth tool and returns a linking challenge", async () => {
    const client = new Client({ name: "anonymous-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools[0]._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["bug_reports:read"] }]);
      const result = await client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "F-0020" } });
      expect(result.isError).toBe(true);
      expect(result._meta?.["mcp/www_authenticate"]).toBeDefined();
      expect(readSharedBugReport).not.toHaveBeenCalled();
    } finally { await client.close(); }
  });

  it("fails closed for revoked tokens, lost roles, and another organization", async () => {
    active = false;
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(401);
    active = true;
    orgRole = "member";
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(403);
    orgRole = "admin";
    introspectedOrg = "org_2";
    jwtVerify.mockResolvedValue({ payload: { sub: "user_1", ph_user_id: "user_1", ph_org_id: "org_2", aud: audience, client_id: "chatgpt-test", scope: "bug_reports:read", exp: expiresAt } });
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(403);
    expect(readSharedBugReport).not.toHaveBeenCalled();
  });

  it.each(["jwks", "introspection", "staff lookup"])("fails closed without prompting reconnect on %s outage", async (stage) => {
    if (stage === "jwks") jwtVerify.mockRejectedValue(new Error("upstream unavailable"));
    if (stage === "introspection") globalThis.fetch = async () => new Response(null, { status: 503 });
    if (stage === "staff lookup") getUser.mockRejectedValue(new Error("upstream unavailable"));
    const response = await request(app).post("/mcp").set("Authorization", `Bearer ${token}`)
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "titanos_read", arguments: {} } });
    expect(response.status).toBe(503);
    expect(response.headers["www-authenticate"]).toBeUndefined();
    expect(response.body).toEqual({ error: "authorization_service_unavailable" });
    expect(invokeRead).not.toHaveBeenCalled();
  });

  it("rejects expired or incorrectly scoped tokens before report reads", async () => {
    jwtVerify.mockResolvedValue({ payload: { sub: "user_1", ph_user_id: "user_1", ph_org_id: "org_1", aud: audience, client_id: "chatgpt-test",
      scope: "bug_reports:read", exp: Math.floor(Date.now() / 1000) - 1 } });
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(401);
    jwtVerify.mockResolvedValue({ payload: { sub: "user_1", ph_user_id: "user_1", ph_org_id: "org_1", aud: audience, client_id: "chatgpt-test",
      scope: "other:read", exp: Math.floor(Date.now() / 1000) + 300 } });
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(401);
    jwtVerify.mockRejectedValue(Object.assign(new Error(), { code: "ERR_JWT_CLAIM_VALIDATION_FAILED" }));
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(401);
    expect(readSharedBugReport).not.toHaveBeenCalled();
  });

  it("rejects a portal identity even with a valid bearer token", async () => {
    getUser.mockResolvedValue({ id: "user_1", accountType: "PORTAL_CUSTOMER", mustSetPassword: false });
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(403);
    expect(readSharedBugReport).not.toHaveBeenCalled();
  });

  it("rejects mismatched signed and introspected PH identities", async () => {
    jwtVerify.mockResolvedValue({ payload: { sub: "employee_1", ph_user_id: "user_2", ph_org_id: "org_1", aud: audience,
      client_id: "chatgpt-test", scope: "bug_reports:read", exp: expiresAt } });
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(401);
    jwtVerify.mockResolvedValue({ payload: { sub: "employee_1", ph_user_id: "user_1", ph_org_id: "org_2", aud: audience,
      client_id: "chatgpt-test", scope: "bug_reports:read", exp: expiresAt } });
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(401);
    expect(readSharedBugReport).not.toHaveBeenCalled();
  });

  it("rejects a valid token issued to another OAuth client", async () => {
    jwtVerify.mockResolvedValue({ payload: { sub: "user_1", ph_user_id: "user_1", ph_org_id: "org_1", aud: audience,
      client_id: "different-client", scope: "bug_reports:read", exp: expiresAt } });
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${token}`).send({})).status).toBe(401);
    expect(readSharedBugReport).not.toHaveBeenCalled();
  });
});
