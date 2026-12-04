import { beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import express from "express";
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
let requestedScopes: string[];
let app: express.Express;
const challenge = `${"Ab9_-".repeat(300)}==`;
const provider = { getOAuth2LoginRequest, acceptOAuth2LoginRequest, getOAuth2ConsentRequest, acceptOAuth2ConsentRequest,
  rejectOAuth2ConsentRequest, listOAuth2ConsentSessions, revokeOAuth2ConsentSessions };

jest.unstable_mockModule("../services/mcp/oryDevConfig", () => ({ getOryDevConfig: () => config }));
jest.unstable_mockModule("../services/mcp/oryDevOAuth", () => ({
  oryDevApi: () => provider,
  validChatGptRequest: () => ({ clientId: "chatgpt-test", scopes: requestedScopes }),
  trustedChatGptClient: () => true,
  safeOryRedirect: (value: string) => value === "https://ory-dev.example.com/oauth2/auth?resume=1" ? value : null,
}));
jest.unstable_mockModule("../tenantContext", () => ({ getRequestOrganizationId: () => "org_1",
  getUserOrganizations }));
jest.unstable_mockModule("../services/bugReports/readSharedBugReport", () => ({
  mayReadBugReports: (role: string) => role === "admin" || role === "owner",
}));

beforeAll(async () => {
  const { registerChatGptConnectionRoutes } = await import("../routes/chatGptConnection.routes");
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = actor as typeof req.user;
    req.session = sessionStore as unknown as typeof req.session;
    req.isAuthenticated = (() => !!actor) as typeof req.isAuthenticated;
    req.orgRole = orgRole;
    next();
  });
  registerChatGptConnectionRoutes(app, (_req, _res, next) => next());
});
beforeEach(() => {
  jest.clearAllMocks();
  actor = { id: "employee_1", accountType: "INTERNAL_USER", email: "employee@example.com" };
  orgRole = "admin";
  sessionStore = {};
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

  it("grants business read only through explicit employee consent for the DEV resource", async () => {
    requestedScopes = ["bug_reports:read", "business:read", "offline_access"];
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

  it("shows provider grants separately from plugin installation and revokes the authorized client", async () => {
    listOAuth2ConsentSessions.mockResolvedValue({ data: [{
      consent_request_id: "grant_1", context: { ph_org_id: "org_1", integration: "chatgpt_bug_report" }, grant_scope: ["bug_reports:read"],
      grant_access_token_audience: [resource], consent_request: { client: { client_id: "chatgpt-test" } },
    }] });
    const status = await request(app).get("/api/ai/connections/chatgpt/status");
    expect(status.body.data).toEqual(expect.objectContaining({ authorizationGranted: true, pluginInstallation: "unknown" }));
    const revoked = await request(app).post("/api/ai/connections/chatgpt/revoke").set("Origin", config.webOrigin)
      .set("X-Chatgpt-Revoke-Csrf", status.body.data.csrfToken).send({});
    expect(revoked.status).toBe(200);
    expect(revokeOAuth2ConsentSessions).toHaveBeenCalledWith({ subject: "employee_1", consentRequestId: "grant_1" });
  });

  it("recognizes and revokes an owner-approved business read grant without losing legacy bug-report grants", async () => {
    listOAuth2ConsentSessions.mockResolvedValue({ data: [
      { consent_request_id: "business_grant", context: { ph_org_id: "org_1", integration: "chatgpt_business_read" },
        grant_scope: ["business:read"], grant_access_token_audience: [resource], consent_request: { client: { client_id: "chatgpt-test" } } },
      { consent_request_id: "legacy_grant", context: { ph_org_id: "org_1", integration: "chatgpt_bug_report" },
        grant_scope: ["bug_reports:read"], grant_access_token_audience: [resource], consent_request: { client: { client_id: "chatgpt-test" } } },
    ] });
    const status = await request(app).get("/api/ai/connections/chatgpt/status");
    expect(status.body.data).toMatchObject({ authorizationGranted: true, scope: "business:read" });
    const revoked = await request(app).post("/api/ai/connections/chatgpt/revoke").set("Origin", config.webOrigin)
      .set("X-Chatgpt-Revoke-Csrf", status.body.data.csrfToken).send({});
    expect(revoked.status).toBe(200);
    expect(revokeOAuth2ConsentSessions).toHaveBeenCalledTimes(2);
  });
});
