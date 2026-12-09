import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import express from "express";
import expressSession from "express-session";
import request from "supertest";

const resource = "https://api-dev.printershero.com/mcp";
const config = { apiBaseUrl: "https://ory-dev.example.com", apiKey: "test", redirectUri: "https://chatgpt.com/connector/oauth/test",
  clientId: "chatgpt-test", resource, issuer: "https://ory-dev.example.com", webOrigin: "https://dev.printershero.com" };
const getOAuth2LoginRequest = jest.fn<(...args: any[]) => Promise<any>>();
const acceptOAuth2LoginRequest = jest.fn<(...args: any[]) => Promise<any>>();
const getOAuth2ConsentRequest = jest.fn<(...args: any[]) => Promise<any>>();
const acceptOAuth2ConsentRequest = jest.fn<(...args: any[]) => Promise<any>>();
const rejectOAuth2ConsentRequest = jest.fn<(...args: any[]) => Promise<any>>();
const listOAuth2ConsentSessions = jest.fn<(...args: any[]) => Promise<any>>();
const revokeOAuth2ConsentSessions = jest.fn<(...args: any[]) => Promise<any>>();
const getUserOrganizations = jest.fn<(...args: any[]) => Promise<any>>();
let actor: { id: string; accountType: string; email: string } | null;
let orgRole: string;
let sessionStore: Record<string, unknown>;
let sessionId: string;
const previousSecret = process.env.SESSION_SECRET;
let requestedScopes: string[];
let app: express.Express;
const challenge = `${"Ab9_-".repeat(300)}==`;
const provider = { getOAuth2LoginRequest, acceptOAuth2LoginRequest, getOAuth2ConsentRequest, acceptOAuth2ConsentRequest,
  rejectOAuth2ConsentRequest, listOAuth2ConsentSessions, revokeOAuth2ConsentSessions };

const execute = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../db', () => ({ db: { execute, transaction: async (fn: Function) => fn({ execute }) } }));

jest.unstable_mockModule("../services/mcp/oryDevConfig", () => ({ getOryDevConfig: () => config }));
jest.unstable_mockModule("../services/mcp/oryDevOAuth", () => ({
  oryDevApi: () => provider,
  validChatGptRequest: () => ({ clientId: "chatgpt-test", scopes: requestedScopes }),
  trustedChatGptClient: () => true,
  safeOryRedirect: (value: string) => value === "https://ory-dev.example.com/oauth2/auth?resume=1" ? value : null,
}));
jest.unstable_mockModule("../tenantContext", () => ({ getRequestOrganizationId: () => "org_1",
  existingTenantContext: (_req:any,_res:any,next:Function)=>next(),
  getUserOrganizations }));
jest.unstable_mockModule("../services/bugReports/readSharedBugReport", () => ({
  mayReadBugReports: (role: string) => role === "admin" || role === "owner",
}));

beforeAll(async () => {
  process.env.SESSION_SECRET = "local-test-session-secret";
  const { registerChatGptConnectionRoutes } = await import("../routes/chatGptConnection.routes");
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = actor as typeof req.user;
    req.session = sessionStore as unknown as typeof req.session;
    req.sessionID = sessionId;
    req.isAuthenticated = (() => !!actor) as typeof req.isAuthenticated;
    req.orgRole = orgRole;
    req.organizationId = 'org_1';
    next();
  });
  registerChatGptConnectionRoutes(app, (_req, _res, next) => next());
});
afterAll(() => {
  if (previousSecret === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = previousSecret;
});
beforeEach(() => {
  jest.clearAllMocks();
  execute.mockResolvedValue({ rows: [{}] });
  actor = { id: "employee_1", accountType: "INTERNAL_USER", email: "employee@example.com" };
  orgRole = "admin";
  sessionStore = {};
  sessionId = "local-session-1";
  requestedScopes = ["bug_reports:read", "offline_access"];
  getUserOrganizations.mockResolvedValue([{ organizationId: "org_1", name: "Test Shop" }]);
  getOAuth2LoginRequest.mockResolvedValue({ data: { subject: "employee_1", skip: false } });
  acceptOAuth2LoginRequest.mockResolvedValue({ data: { redirect_to: "https://ory-dev.example.com/oauth2/auth?resume=1" } });
  getOAuth2ConsentRequest.mockResolvedValue({ data: { subject: "employee_1", skip: false } });
  acceptOAuth2ConsentRequest.mockResolvedValue({ data: { redirect_to: "https://ory-dev.example.com/oauth2/auth?resume=1" } });
  rejectOAuth2ConsentRequest.mockResolvedValue({ data: { redirect_to: "https://ory-dev.example.com/oauth2/auth?resume=1" } });
  listOAuth2ConsentSessions.mockResolvedValue({ data: [] });
  revokeOAuth2ConsentSessions.mockResolvedValue({ data: {} });
});

describe("PH ChatGPT OAuth login and consent bridge", () => {
  it("accepts consent when a concurrent status request finishes last on the same session cookie", async () => {
    const { registerChatGptConnectionRoutes } = await import("../routes/chatGptConnection.routes");
    const concurrentApp = express();
    concurrentApp.use(express.json());
    // MemoryStore serializes the full session on set, like connect-pg-simple.
    concurrentApp.use(expressSession({ secret: "local-test-session-secret", resave: false, saveUninitialized: false }));
    concurrentApp.get("/test-login", (req, res) => {
      Object.assign(req.session, { employee: true });
      res.sendStatus(204);
    });
    concurrentApp.use((req, _res, next) => {
      if ("employee" in req.session) req.user = actor as typeof req.user;
      req.isAuthenticated = (() => !!req.user) as typeof req.isAuthenticated;
      req.orgRole = "owner";
      req.organizationId = 'org_1';
      next();
    });
    registerChatGptConnectionRoutes(concurrentApp, (_req, _res, next) => next());
    const browser = request.agent(concurrentApp);
    await browser.get("/test-login").expect(204);
    let statusLoaded!: () => void;
    let finishStatus!: () => void;
    const started = new Promise<void>((resolve) => { statusLoaded = resolve; });
    const finish = new Promise<void>((resolve) => { finishStatus = resolve; });
    listOAuth2ConsentSessions.mockImplementationOnce(async () => {
      statusLoaded();
      await finish;
      return { data: [{ consent_request_id: "prior_grant", context: { ph_org_id: "org_1", integration: "chatgpt_bug_report" },
        grant_scope: ["bug_reports:read"], grant_access_token_audience: [resource], consent_request: { client: { client_id: "chatgpt-test" } } }] };
    });
    const root = "/api/ai/connections/chatgpt";
    const status = browser.get(root + "/status").then((response) => response.status);
    await started;
    const consent = await browser.get(root + "/oauth/consent")
      .query({ consent_challenge: challenge }).set("Accept", "application/json");
    finishStatus();
    expect(await status).toBe(200);
    expect(consent.status).toBe(200);
    const submit = await browser.post(root + "/oauth/consent")
      .set("Origin", config.webOrigin).set("X-Chatgpt-Consent-Csrf", consent.body.data.csrfToken)
      .send({ consentChallenge: challenge, approve: true });
    expect({ status: submit.status, error: submit.body.error }).toEqual({ status: 200, error: undefined });
    expect(acceptOAuth2ConsentRequest).toHaveBeenCalledTimes(1);
  });

  it("requires the existing employee session and owner/admin role", async () => {
    actor = null;
    const redirected = await request(app).get(`/api/ai/connections/chatgpt/oauth/login?login_challenge=${encodeURIComponent(challenge)}`);
    expect(redirected.status).toBe(303);
    const loginUrl = new URL(redirected.headers.location);
    expect(loginUrl.origin).toBe(config.webOrigin);
    expect(loginUrl.pathname).toBe("/login");
    expect(loginUrl.searchParams.get("returnTo")).toBe(`${new URL(resource).origin}/api/ai/connections/chatgpt/oauth/login?login_challenge=${encodeURIComponent(challenge)}`);
    actor = { id: "employee_1", accountType: "PORTAL_CUSTOMER", email: "portal@example.com" };
    expect((await request(app).get(`/api/ai/connections/chatgpt/oauth/login?login_challenge=${challenge}`)).status).toBe(403);
    actor.accountType = "INTERNAL_USER";
    orgRole = "member";
    expect((await request(app).get(`/api/ai/connections/chatgpt/oauth/login?login_challenge=${challenge}`)).status).toBe(403);
    expect(acceptOAuth2LoginRequest).not.toHaveBeenCalled();
  });

  it("accepts Ory login with the PH user as subject, never a caller org", async () => {
    const response = await request(app).get(`/api/ai/connections/chatgpt/oauth/login?login_challenge=${encodeURIComponent(challenge)}`);
    expect(response.status).toBe(303);
    expect(acceptOAuth2LoginRequest).toHaveBeenCalledWith(expect.objectContaining({
      loginChallenge: challenge,
      acceptOAuth2LoginRequest: { subject: "employee_1", remember: false },
    }));
    expect((await request(app).get(`/api/ai/connections/chatgpt/oauth/login?login_challenge=${challenge}`)
      .set("X-Organization-Id", "org_2")).status).toBe(400);
    getOAuth2LoginRequest.mockResolvedValue({ data: { subject: "another_user", skip: true } });
    expect((await request(app).get(`/api/ai/connections/chatgpt/oauth/login?login_challenge=${challenge}`)).status).toBe(403);
  });

  it("validates an unauthenticated consent handoff before sending the employee to PH login", async () => {
    actor = null;
    const path = `/api/ai/connections/chatgpt/oauth/consent?consent_challenge=${encodeURIComponent(challenge)}`;
    const response = await request(app).get(path);
    expect(response.status).toBe(303);
    expect(new URL(response.headers.location).searchParams.get("returnTo")).toBe(`${new URL(resource).origin}${path}`);
    expect(getOAuth2ConsentRequest).not.toHaveBeenCalled();
  });

  it("rejects malformed and excessive challenges before login or provider calls", async () => {
    actor = null;
    for (const suffix of ["bad%0A", "abc+defghi", "abcdefghi===", "a".repeat(4097), "abcdefgh&login_challenge=ijklmnop", "abcdefgh&next=evil"]) {
      expect((await request(app).get(`/api/ai/connections/chatgpt/oauth/login?login_challenge=${suffix}`)).status).toBe(400);
    }
    actor = { id: "employee_1", accountType: "INTERNAL_USER", email: "employee@example.com" };
    expect((await request(app).get("/api/ai/connections/chatgpt/oauth/consent?consent_challenge=abcdefghi===")).status).toBe(400);
    expect(getOAuth2LoginRequest).not.toHaveBeenCalled();
    expect(getOAuth2ConsentRequest).not.toHaveBeenCalled();
  });

  it("requires explicit CSRF-protected consent and grants only the current PH organization and DEV resource", async () => {
    const path = `/api/ai/connections/chatgpt/oauth/consent?consent_challenge=${encodeURIComponent(challenge)}`;
    const browserPage = await request(app).get(path).set("Accept", "text/html");
    expect(browserPage.status).toBe(303);
    expect(new URL(browserPage.headers.location).origin).toBe(config.webOrigin);
    expect(new URL(browserPage.headers.location).searchParams.get("chatgpt_consent")).toBe(challenge);
    const details = await request(app).get(path).set("Accept", "application/json");
    expect(details.status).toBe(200);
    expect(details.body.data.organizationName).toBe("Test Shop");
    const csrf = details.body.data.csrfToken;
    expect((await request(app).post("/api/ai/connections/chatgpt/oauth/consent")
      .set("Origin", "https://evil.example.com").set("X-Chatgpt-Consent-Csrf", csrf)
      .send({ consentChallenge: challenge, approve: true })).status).toBe(403);
    const approved = await request(app).post("/api/ai/connections/chatgpt/oauth/consent")
      .set("Origin", config.webOrigin).set("X-Chatgpt-Consent-Csrf", csrf)
      .send({ consentChallenge: challenge, approve: true, organizationId: "org_2" });
    expect(approved.status).toBe(200);
    expect(acceptOAuth2ConsentRequest).toHaveBeenCalledWith(expect.objectContaining({
      acceptOAuth2ConsentRequest: expect.objectContaining({ grant_scope: ["bug_reports:read", "offline_access"],
        grant_access_token_audience: [resource], remember: false,
        session: expect.objectContaining({ access_token: { ph_user_id: "employee_1", ph_org_id: "org_1" } }) }),
    }));
    expect((await request(app).post("/api/ai/connections/chatgpt/oauth/consent")
      .set("Origin", config.webOrigin).set("X-Chatgpt-Consent-Csrf", csrf)
      .send({ consentChallenge: challenge, approve: true })).status).toBe(403);
  });

  it.each([true, false])("grants the approved business read scopes when offline access was requested: %s", async (offline) => {
    requestedScopes = ["bug_reports:read", "business:read"];
    if (offline) requestedScopes.push("offline_access");
    const path = `/api/ai/connections/chatgpt/oauth/consent?consent_challenge=${encodeURIComponent(challenge)}`;
    const details = await request(app).get(path).set("Accept", "application/json");
    expect(details.body.data.scopes).toEqual(requestedScopes);
    const approved = await request(app).post("/api/ai/connections/chatgpt/oauth/consent")
      .set("Origin", config.webOrigin).set("X-Chatgpt-Consent-Csrf", details.body.data.csrfToken)
      .send({ consentChallenge: challenge, approve: true });
    expect(approved.status).toBe(200);
    expect(acceptOAuth2ConsentRequest).toHaveBeenCalledWith(expect.objectContaining({
      acceptOAuth2ConsentRequest: expect.objectContaining({ grant_scope: requestedScopes,
        grant_access_token_audience: [resource], context: { ph_org_id: "org_1", integration: "chatgpt_business_read" },
        session: expect.objectContaining({ access_token: { ph_user_id: "employee_1", ph_org_id: "org_1" } }) }),
    }));
  });

  it("binds native revoke submission to the displayed grants and browser session", async () => {
    listOAuth2ConsentSessions.mockResolvedValue({ data: [{
      consent_request_id: "grant_1", context: { ph_org_id: "org_1", integration: "chatgpt_bug_report" }, grant_scope: ["bug_reports:read"],
      grant_access_token_audience: [resource], consent_request: { client: { client_id: "chatgpt-test" } },
    }] });
    const status = await request(app).get("/api/ai/connections/chatgpt/status");
    expect(status.body.data).toEqual(expect.objectContaining({ authorizationGranted: true, pluginInstallation: "unknown" }));
    sessionId = "different-session";
    expect((await request(app).post("/api/ai/connections/chatgpt/revoke").set("Origin", config.webOrigin)
      .set("X-Chatgpt-Revoke-Csrf", status.body.data.csrfToken).send({})).status).toBe(403);
    sessionId = "local-session-1";
    listOAuth2ConsentSessions.mockResolvedValueOnce({ data: [] });
    expect((await request(app).post("/api/ai/connections/chatgpt/revoke").set("Origin", config.webOrigin)
      .set("X-Chatgpt-Revoke-Csrf", status.body.data.csrfToken).send({})).status).toBe(403);
    expect(revokeOAuth2ConsentSessions).not.toHaveBeenCalled();
    const captured = await request(app).post("/api/ai/connections/chatgpt/revoke/input").set("Origin", config.webOrigin)
      .set("X-Chatgpt-Revoke-Csrf", status.body.data.csrfToken).send({});
    expect(captured.status).toBe(200);
    expect(Object.keys(captured.body.data)).toEqual(['handle']);
  });

  it("recognizes business and legacy grants in the same reviewed selection", async () => {
    listOAuth2ConsentSessions.mockResolvedValue({ data: [
      { consent_request_id: "business_grant", context: { ph_org_id: "org_1", integration: "chatgpt_business_read" },
        grant_scope: ["business:read"], grant_access_token_audience: [resource], consent_request: { client: { client_id: "chatgpt-test" } } },
      { consent_request_id: "legacy_grant", context: { ph_org_id: "org_1", integration: "chatgpt_bug_report" },
        grant_scope: ["bug_reports:read"], grant_access_token_audience: [resource], consent_request: { client: { client_id: "chatgpt-test" } } },
    ] });
    const status = await request(app).get("/api/ai/connections/chatgpt/status");
    expect(status.body.data).toMatchObject({ authorizationGranted: true, scope: "business:read" });
    const captured = await request(app).post("/api/ai/connections/chatgpt/revoke/input").set("Origin", config.webOrigin)
      .set("X-Chatgpt-Revoke-Csrf", status.body.data.csrfToken).send({});
    const {staffOperationsFor}=await import('../operations');
    const review=await staffOperationsFor(app).preview('chatgpt.revoke_connection',{organizationId:'org_1',userId:'employee_1',organizationRole:'admin',permissions:[]},captured.body.data);
    expect(review.preview.details.grantCount).toBe(2);
  });

  it('withholds grant IDs and CSRF from dispatch, and refuses stale authority', async () => {
    const { staffOperationsFor } = await import('../operations');
    const registry = staffOperationsFor(app);
    const staff = { userId: 'employee_1', organizationId: 'org_1', organizationRole: 'admin', permissions: [] };
    const root = '/api/ai/connections/chatgpt';
    listOAuth2ConsentSessions.mockResolvedValue({ data: [{ consent_request_id: 'private-grant-marker',
      context: { ph_org_id: 'org_1', integration: 'chatgpt_bug_report' }, grant_scope: ['bug_reports:read'],
      grant_access_token_audience: [resource], consent_request: { client: { client_id: 'chatgpt-test' } } }] });
    const status = await request(app).get(root + '/status');
    const captured = await request(app).post(root + '/revoke/input').set('Origin', config.webOrigin)
      .set('X-Chatgpt-Revoke-Csrf', status.body.data.csrfToken).send({});
    expect(captured.status).toBe(200);
    const snapshot = await registry.preview('chatgpt.revoke_connection', staff, captured.body.data);
    const read = await registry.readWithReceipt('chatgpt.connection_status', staff, {});
    expect(JSON.stringify([read, snapshot])).not.toMatch(/csrfToken|private-grant-marker/);
    execute.mockResolvedValueOnce({ rows: [] });
    const { db } = await import('../db');
    const confirm = () => db.transaction(tx => registry.execute('chatgpt.revoke_connection', staff, captured.body.data, tx));
    await expect(confirm()).rejects.toThrow(/unavailable/);
    expect(revokeOAuth2ConsentSessions).not.toHaveBeenCalled();
  });
});
