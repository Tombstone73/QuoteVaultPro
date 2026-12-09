import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import express from "express";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { createServer, type Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const getUser = jest.fn<(...args: any[]) => Promise<any>>();
const readSharedBugReport = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule("../storage", () => ({ storage: { getUser } }));
jest.unstable_mockModule("../tenantContext", () => ({ getRequestOrganizationId: (req: { organizationId: string }) => req.organizationId }));
jest.unstable_mockModule("../services/bugReports/readSharedBugReport", () => ({
  readSharedBugReport, mayReadBugReports: (role: string) => role === "admin" || role === "owner",
}));

const resource = "https://api-dev.printershero.com/mcp";
const issuer = "https://identity.example.com";
const originalFetch = globalThis.fetch;
let privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let foreignKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let jwks: { keys: Record<string, unknown>[] };
let active = true;
let introspectedOrg = "org_1";
let expiresAt: number;
let scope: string;
let grantTokens: Map<string, number> | undefined;
let app: express.Express;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  foreignKey = (await generateKeyPair("RS256")).privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "dev-key", alg: "RS256", use: "sig" }] };
  Object.assign(process.env, {
    MCP_DEV_ENABLED: "true", RAILWAY_ENVIRONMENT_NAME: "dev", MCP_DEV_RESOURCE_URL: resource,
    MCP_DEV_ISSUER: issuer, MCP_DEV_JWKS_URL: `${issuer}/.well-known/jwks.json`, MCP_DEV_INTROSPECTION_URL: `${issuer}/admin/oauth2/introspect`,
    ORY_CHATGPT_CLIENT_ID: "chatgpt-test", ORY_DEV_API_KEY: "test-only-project-key",
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `${issuer}/.well-known/jwks.json`) return new Response(JSON.stringify(jwks), { status: 200 });
    if (String(input) === `${issuer}/admin/oauth2/introspect`) {
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer test-only-project-key");
      const token = (init?.body as URLSearchParams).get("token") ?? "";
      const exp = grantTokens ? grantTokens.get(token) : expiresAt;
      if (exp === undefined) return Response.json({ active: false });
      return new Response(JSON.stringify({ active, sub: "user_1",
      client_id: "chatgpt-test", aud: [resource], scope, exp,
      ext: { ph_user_id: "user_1", ph_org_id: introspectedOrg } }), { status: 200 });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  const { registerMcpBugReportRoutes } = await import("../routes/mcpBugReports.routes");
  app = express();
  app.use(express.json());
  registerMcpBugReportRoutes(app, (req, res, next) => {
    if (req.headers["x-organization-id"] !== "org_1") return res.status(403).json({ error: "no_membership" });
    req.organizationId = "org_1";
    req.orgRole = "admin";
    next();
  });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
});
afterAll(async () => { globalThis.fetch = originalFetch; if (server) await new Promise<void>((resolve) => server.close(() => resolve())); });
beforeEach(() => {
  jest.clearAllMocks();
  active = true;
  scope = "bug_reports:read";
  grantTokens = undefined;
  introspectedOrg = "org_1";
  expiresAt = Math.floor(Date.now() / 1000) + 300;
  getUser.mockResolvedValue({ id: "user_1", accountType: "INTERNAL_USER", mustSetPassword: false });
  readSharedBugReport.mockResolvedValue({ report: { referenceNumber: "F-0020", title: "Synthetic report", type: "feature",
    severity: "medium", status: "open", createdAt: new Date(), description: "A saved report" }, notes: [], currentReview: null });
});

async function signedToken(overrides: { signingKey?: typeof privateKey; issuer?: string; audience?: string | string[];
  expiresAt?: number; nestedClaims?: boolean; jti?: string } = {}) {
  const phClaims = overrides.nestedClaims
    ? { ext: { ph_user_id: "user_1", ph_org_id: "org_1" } }
    : { ph_user_id: "user_1", ph_org_id: "org_1" };
  return new SignJWT({ ...phClaims, jti: overrides.jti, client_id: "chatgpt-test", scope })
    .setProtectedHeader({ alg: "RS256", kid: "dev-key" }).setIssuer(overrides.issuer ?? issuer)
    .setAudience(overrides.audience ?? resource).setSubject("user_1")
    .setExpirationTime(overrides.expiresAt ?? expiresAt).sign(overrides.signingKey ?? privateKey);
}

describe("MCP real JWT verification", () => {
  it("initializes through the real MCP client and reads only after a signed, active token", async () => {
    const bearer = await signedToken();
    const client = new Client({ name: "jwt-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools[0].name).toBe("titanos_get_bug_report");
      const result = await client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "F-0020" } });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain("Synthetic report");
      expect(readSharedBugReport).toHaveBeenCalledWith("org_1", { referenceNumber: "F-0020" });
    } finally { await client.close(); }
  });

  it("reads across expiry and two rotating refresh exchanges on the same test grant", async () => {
    const issuerApp = express();
    issuerApp.use(express.urlencoded({ extended: false }));
    const challenge = await request(app).post("/mcp").send({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "titanos_get_bug_report" } });
    const requested = /scope="([^"]+)"/.exec(challenge.headers["www-authenticate"])?.[1];
    expect(requested).toBe("bug_reports:read offline_access");
    scope = requested!;
    const code = randomUUID();
    let codeAvailable = true;
    let refreshToken: string | undefined;
    const issued = new Map<string, number>();
    grantTokens = issued;
    issuerApp.post("/token", async (req, res) => {
      const initial = req.body.grant_type === "authorization_code";
      const validCode = initial && codeAvailable && req.body.code === code;
      const validRefresh = req.body.grant_type === "refresh_token" && refreshToken && req.body.refresh_token === refreshToken;
      if (!validCode && !validRefresh) {
        return res.status(400).json({ error: "invalid_grant" });
      }
      codeAvailable = false;
      const exp = Math.floor(Date.now() / 1000) + (initial ? 3 : 300);
      const access = await signedToken({ expiresAt: exp, nestedClaims: true, jti: randomUUID() });
      issued.set(access, exp);
      refreshToken = scope.split(" ").includes("offline_access") ? randomUUID() : undefined;
      return res.json({ access_token: access, refresh_token: refreshToken, token_type: "Bearer" });
    });
    const client = new Client({ name: "renewal-test", version: "1" });
    let access: string;
    const call = () => client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "F-0020" } });
    const exchange = (params: Record<string, string>) => request(issuerApp).post("/token").type("form").send(params);
    try {
      let tokens = (await exchange({ grant_type: "authorization_code", code }).expect(200)).body;
      access = tokens.access_token;
      await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("Authorization", `Bearer ${access}`);
          return globalThis.fetch(input, { ...init, headers });
        },
      }));
      expect((await call()).isError).not.toBe(true);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, issued.get(access)! * 1000 - Date.now()) + 20));
      expect((await call())._meta?.["mcp/www_authenticate"]).toEqual([expect.stringContaining("invalid_token")]);
      for (let rotation = 0; rotation < 2; rotation++) {
        const previous = tokens.refresh_token;
        tokens = (await exchange({ grant_type: "refresh_token", refresh_token: previous }).expect(200)).body;
        expect(typeof tokens.refresh_token).toBe("string");
        expect(tokens.refresh_token !== previous).toBe(true);
        access = tokens.access_token;
        expect((await call()).isError).not.toBe(true);
      }
      expect(readSharedBugReport).toHaveBeenCalledTimes(3);
      await exchange({ grant_type: "authorization_code", code }).expect(400);
    } finally {
      await client.close();
    }
  }, 15000);

  it("rejects forged, expired, wrong-issuer, wrong-audience, and revoked tokens", async () => {
    for (const options of [
      { signingKey: foreignKey }, { expiresAt: Math.floor(Date.now() / 1000) - 1 },
      { issuer: "https://other.example.com" }, { audience: "https://api.printershero.com/mcp" },
      { audience: [resource, "https://api.printershero.com/mcp"] },
    ]) {
      const bearer = await signedToken(options);
      const response = await request(app).post("/mcp").set("Authorization", `Bearer ${bearer}`).send({});
      expect(response.status).toBe(401);
    }
    active = false;
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${await signedToken()}`).send({})).status).toBe(401);
    introspectedOrg = "org_2";
    active = true;
    expect((await request(app).post("/mcp").set("Authorization", `Bearer ${await signedToken()}`).send({})).status).toBe(401);
    expect(readSharedBugReport).not.toHaveBeenCalled();
  });

  it("accepts Ory's signed ext claims when they match introspection", async () => {
    const bearer = await signedToken({ nestedClaims: true });
    const client = new Client({ name: "ory-ext-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "titanos_get_bug_report", arguments: { reference: "F-0020" } });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result)).toContain("Synthetic report");
    } finally { await client.close(); }
  });
});
