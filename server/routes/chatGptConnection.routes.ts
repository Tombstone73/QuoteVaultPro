import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import { z } from 'zod';
import { db } from '../db';
import { aiAdminPolicy } from '../operations/aiAdministration';
import { capturedSettingsInput, settingsCapture, settingsReceiptOwner } from '../operations/settingsCapture';
import { completedChatGptRevoke, latestChatGptRevoke, submitChatGptRevoke } from '../services/chatGptRevokeSubmissions';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { defineStaffProtected, defineStaffRead, staffOperationsFor, staffActorFromRequest, StaffOperationError, type StaffOperationActor } from '../operations';
import { DEVELOPMENT_API_ORIGIN } from "@shared/deploymentOrigins";
import { CHATGPT_V3_PILOT_ROOT, isOryChallenge, parseChatGptOAuthContinuation } from "@shared/chatGptOAuthHandoff";
import { existingTenantContext, getRequestOrganizationId, getUserOrganizations } from "../tenantContext";
import { mayReadBugReports } from "../services/bugReports/readSharedBugReport";
import { getOryDevConfig, type OryDevConfig } from "../services/mcp/oryDevConfig";
import { oryDevApi, safeOryRedirect, trustedChatGptClient, validChatGptRequest } from "../services/mcp/oryDevOAuth";
import type { LiveReadConfig } from '../services/mcp/liveReadConfig';

const ROOT = "/api/ai/connections/chatgpt";
type ConsentSession = { challenge: string; token: string; userId?: string | null; organizationId?: string };
type PhSession = Request["session"] & { chatgptConsent?: ConsentSession; chatgptV3Consent?: ConsentSession };

function session(req: Request): PhSession { return req.session as PhSession; }
function token(): string { return randomBytes(24).toString("base64url"); }
function matchingToken(actual: string | undefined, expected: string | undefined): boolean {
  if (!actual || !expected) return false;
  const supplied = Buffer.from(actual);
  const required = Buffer.from(expected);
  return supplied.length === required.length && timingSafeEqual(supplied, required);
}
// A status GET can overlap a consent GET. Signing the displayed grant set
// avoids saving a stale copy of the PH session over the pending consent.
function revokeToken(req: Request, grants: { consent_request_id?: string }[], revision: string): string | undefined {
  if (!grants.length || grants.some((grant) => !grant.consent_request_id)) return undefined;
  if (!req.sessionID || !process.env.SESSION_SECRET) throw new Error("Missing session configuration");
  const grantIds = grants.map((grant) => grant.consent_request_id).sort();
  return createHmac("sha256", process.env.SESSION_SECRET)
    .update(JSON.stringify(["chatgpt-revoke-v2", req.sessionID, actorId(req), getRequestOrganizationId(req), grantIds, revision]))
    .digest("base64url");
}
function actorId(req: Request): string | null {
  const user = req.user as { id?: string; accountType?: string; mustSetPassword?: boolean } | undefined;
  return user?.id && user.accountType !== "PORTAL_CUSTOMER" && !user.mustSetPassword ? user.id : null;
}
function allowedActor(req: Request): boolean { return !!actorId(req) && mayReadBugReports(req.orgRole); }
function requestHandoff(req: Request, origin: string) {
  try {
    return parseChatGptOAuthContinuation(new URL(req.originalUrl, origin).href, origin);
  } catch { return null; }
}
function sameOrigin(req: Request, config: OryDevConfig): boolean {
  return req.get("origin") === config.webOrigin && req.get("content-type")?.startsWith("application/json") === true;
}
function loginRedirect(handoffHref: string, config: OryDevConfig): string {
  return `${config.webOrigin}/login?returnTo=${encodeURIComponent(handoffHref)}`;
}

export function registerChatGptConnectionRoutes(app: Express, tenantContext: RequestHandler, live?: LiveReadConfig): void {
  const config = live ?? getOryDevConfig();
  if (!config) return;
  const root = live?.connectionRoot ?? ROOT;
  const pilot = root === CHATGPT_V3_PILOT_ROOT;
  const apiOrigin = live?.apiOrigin ?? DEVELOPMENT_API_ORIGIN;
  const consentParameter = pilot ? 'chatgpt_v3_consent' : 'chatgpt_consent';
  const activeConfig: OryDevConfig = config;
  const ory = oryDevApi(config);
  const member: RequestHandler = (req, res, next) => {
    if (live && req.get('host')?.toLowerCase() !== new URL(apiOrigin).host) return res.sendStatus(404);
    if (req.headers["x-organization-id"]) return res.status(400).json({ error: "organization_header_not_allowed" });
    if (!req.isAuthenticated()) {
      if (req.method === "GET" && (req.path === `${root}/oauth/login` || req.path === `${root}/oauth/consent`)) {
        const handoff = requestHandoff(req, apiOrigin);
        if (!handoff) return res.status(400).json({ error: "invalid_oauth_challenge" });
        return res.redirect(303, loginRedirect(handoff.href, config));
      }
      return res.status(401).json({ error: "authentication_required" });
    }
    next();
  };
  const ownerAdmin: RequestHandler = (req, res, next) => {
    if (!allowedActor(req)) return res.status(403).json({ error: "bug_report_access_denied" });
    next();
  };

  app.get(`${root}/oauth/login`, member, tenantContext, ownerAdmin, async (req, res) => {
    const handoff = requestHandoff(req, apiOrigin);
    const challenge = handoff?.operation === "login" ? handoff.challenge : null;
    if (!challenge) return res.status(400).json({ error: "invalid_login_challenge" });
    try {
      const { data } = await ory.getOAuth2LoginRequest({ loginChallenge: challenge });
      if (!validChatGptRequest(data, config) || (data.skip === true && data.subject !== actorId(req))) {
        return res.status(403).json({ error: "untrusted_oauth_request" });
      }
      // The existing PH session is authoritative. Ory never receives the PH cookie.
      const accepted = await ory.acceptOAuth2LoginRequest({ loginChallenge: challenge,
        acceptOAuth2LoginRequest: { subject: actorId(req)!, remember: false } });
      const destination = safeOryRedirect(accepted.data.redirect_to, config);
      if (!destination) return res.status(502).json({ error: "invalid_provider_redirect" });
      return res.redirect(303, destination);
    } catch {
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  });

  app.get(`${root}/oauth/consent`, member, tenantContext, ownerAdmin, async (req, res) => {
    const handoff = requestHandoff(req, apiOrigin);
    const challenge = handoff?.operation === "consent" ? handoff.challenge : null;
    if (!challenge) return res.status(400).json({ error: "invalid_consent_challenge" });
    try {
      const { data } = await ory.getOAuth2ConsentRequest({ consentChallenge: challenge });
      const valid = validChatGptRequest(data, config, true);
      if (!valid || data.skip === true || data.subject !== actorId(req)) return res.status(403).json({ error: "untrusted_oauth_request" });
      if (req.get("accept")?.includes("text/html")) {
        return res.redirect(303, `${config.webOrigin}/settings/ai?${consentParameter}=${encodeURIComponent(challenge)}`);
      }
      const csrfToken = token();
      const organizationId = getRequestOrganizationId(req);
      const pending = { challenge, token: csrfToken, ...(live && { userId: actorId(req), organizationId }) };
      if (pilot) session(req).chatgptV3Consent = pending;
      else session(req).chatgptConsent = pending;
      const organization = (await getUserOrganizations(actorId(req)!)).find((item) => item.organizationId === organizationId);
      res.set("Cache-Control", "private, no-store");
      return res.json({ success: true, data: {
        clientName: live?.name ?? "ChatGPT", organizationName: organization?.name ?? "Current organization",
        scopes: valid.scopes, resource: config.resource, csrfToken,
      } });
    } catch {
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  });

  app.post(`${root}/oauth/consent`, member, tenantContext, ownerAdmin, async (req, res) => {
    const challenge = isOryChallenge(req.body?.consentChallenge) ? req.body.consentChallenge as string : null;
    const pending = pilot ? session(req).chatgptV3Consent : session(req).chatgptConsent;
    if (!sameOrigin(req, config) || !challenge || pending?.challenge !== challenge ||
        (live && (pending.userId !== actorId(req) || pending.organizationId !== getRequestOrganizationId(req))) ||
        !matchingToken(req.get("x-chatgpt-consent-csrf"), pending?.token) || typeof req.body?.approve !== "boolean") {
      return res.status(403).json({ error: "invalid_consent_submission" });
    }
    if (pilot) delete session(req).chatgptV3Consent;
    else delete session(req).chatgptConsent;
    try {
      const { data } = await ory.getOAuth2ConsentRequest({ consentChallenge: challenge });
      const valid = validChatGptRequest(data, config, true);
      if (!valid || data.skip === true || data.subject !== actorId(req)) return res.status(403).json({ error: "untrusted_oauth_request" });
      const response = req.body.approve
        ? await ory.acceptOAuth2ConsentRequest({ consentChallenge: challenge, acceptOAuth2ConsentRequest: {
            grant_scope: valid.scopes, grant_access_token_audience: [config.resource], remember: false,
            context: { ph_org_id: getRequestOrganizationId(req),
              integration: valid.scopes.includes("business:read") ? "chatgpt_business_read" : "chatgpt_bug_report" },
            session: { access_token: { ph_user_id: actorId(req), ph_org_id: getRequestOrganizationId(req) },
              id_token: { email: (req.user as { email?: string }).email, email_verified: false } },
          } })
        : await ory.rejectOAuth2ConsentRequest({ consentChallenge: challenge, rejectOAuth2Request: { error: "access_denied" } });
      if (req.body.approve) console.info("[MCP consent] accepted", { offlineAccess: valid.scopes.includes("offline_access") });
      const destination = safeOryRedirect(response.data.redirect_to, config);
      if (!destination) return res.status(502).json({ error: "invalid_provider_redirect" });
      return res.json({ success: true, redirectTo: destination });
    } catch {
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  });

  // The isolated DEV pilot grants are managed in its Ory project. Leave the
  // original DEV settings and native revoke operation bound to its own provider.
  if (pilot) return;

  async function currentGrants(userId: string, orgId: string) {
    const { data: sessions } = await ory.listOAuth2ConsentSessions({ subject: userId, pageSize: 250 })
      .catch(() => { throw new StaffOperationError(503, 'Connection provider unavailable.'); });
    if (sessions.length === 250) throw new Error("Consent listing requires pagination");
    return sessions.filter((item) => {
      const context = item.context as { ph_org_id?: string; integration?: string } | undefined;
      return context?.ph_org_id === orgId && ["chatgpt_bug_report", "chatgpt_business_read"].includes(context.integration ?? "") &&
        item.grant_scope?.some((scope) => scope === "bug_reports:read" || scope === "business:read") && item.grant_access_token_audience?.includes(activeConfig.resource) &&
        trustedChatGptClient(item.consent_request?.client, activeConfig);
    });
  }

  const registry = staffOperationsFor(app);
  const captures = settingsCapture<{ revision: string; count: number }>();
  async function connectionStatus(a: StaffOperationActor) {
      const grants = await currentGrants(a.userId, a.organizationId);
      const targets = grants.map(g => JSON.stringify([g.consent_request_id, [...(g.grant_scope ?? [])].sort()])).sort();
      const revision = createHash('sha256').update(JSON.stringify([activeConfig.apiBaseUrl, activeConfig.clientId, activeConfig.resource, targets])).digest('hex');
      return { data: { providerConfigured: true, authorizationGranted: grants.length > 0, pluginInstallation: 'unknown',
        scope: grants.some(g => g.grant_scope?.includes('business:read')) ? 'business:read' : 'bug_reports:read', resource: activeConfig.resource },
        revision, grants: grants.map(g => ({ consent_request_id: g.consent_request_id })) };
  }
  const status = defineStaffRead({ ...aiAdminPolicy, id: 'chatgpt.connection_status', description: 'Read your organization-scoped ChatGPT connection status.',
    input: z.object({}).strict(), transports: [{ method: 'GET', path: `${ROOT}/status` }],
    async read(a) {
      const result = await connectionStatus(a);
      return { ...result, data: { ...result.data, lastRevocation: await latestChatGptRevoke(a) } };
    }, projectForDispatch: (_a, result) => (result as Awaited<ReturnType<typeof connectionStatus>>).data });
  const delivery = {
    async inspect(actor: StaffOperationActor) {
      const { revision, grants } = await connectionStatus(actor);
      return { revision, ids: grants.flatMap(g => g.consent_request_id ? [g.consent_request_id] : []) };
    },
    async revoke(subject: string, consentRequestId: string) { await ory.revokeOAuth2ConsentSessions({ subject, consentRequestId }); },
  };
  const revoke = defineStaffProtected({ ...aiAdminPolicy, id: 'chatgpt.revoke_connection', version: '2', description: 'Submit revocation of the grants reviewed in your authenticated connection settings.',
    input: capturedSettingsInput, transports: [{ method: 'POST', path: `${ROOT}/revoke` }], effects: ['Revoke your displayed ChatGPT grants in this organization.'],
    authorizeReceipt: settingsReceiptOwner,
    async preview(a, { handle }) {
      const { revision, count } = captures.resolve(a, handle);
      return { summary: 'Submit revocation of the displayed ChatGPT connection. Delivery is checked after commit.', details: { ownerId: a.userId, organizationId: a.organizationId, grantCount: count }, revision };
    },
    async execute(a, { handle }, tx) {
      return submitChatGptRevoke(a, captures.resolve(a, handle).revision, tx, delivery);
    } });
  registry.register(status);
  registry.register(revoke);

  async function readStatus(req: Request) {
    return await registry.read(status.id, staffActorFromRequest(req), {}) as Awaited<ReturnType<typeof connectionStatus>>;
  }
  app.get(`${ROOT}/status`, member, tenantContext, ownerAdmin, async (req, res) => {
    try {
      const { data, grants, revision } = await readStatus(req);
      const csrfToken = revokeToken(req, grants, revision);
      res.set("Cache-Control", "private, no-store");
      return res.json({ success: true, data: { ...data, csrfToken } });
    } catch (error) {
      if (error instanceof StaffOperationError && error.status < 500) return res.status(403).json({ error: 'bug_report_access_denied' });
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  });

  const revokeHandler = (captureOnly: boolean): RequestHandler => async (req, res) => {
    const supplied = req.get("x-chatgpt-revoke-csrf");
    if (!sameOrigin(req, config) || !supplied) {
      return res.status(403).json({ error: "invalid_revoke_submission" });
    }
    try {
      const { grants, revision } = await readStatus(req);
      if (!matchingToken(supplied, revokeToken(req, grants, revision))) {
        return res.status(403).json({ error: "invalid_revoke_submission" });
      }
      const actor = staffActorFromRequest(req);
      const input = captures.capture(actor, { revision, count: grants.length });
      const data = captureOnly ? input : await (async () => {
        const result = await withOperationalEventScope(() => db.transaction(tx => registry.execute(revoke.id, actor, input, tx))) as { submissionId: string };
        return completedChatGptRevoke(actor, result.submissionId);
      })();
      return res.set('Cache-Control', 'private, no-store').json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError && error.status < 500) return res.status(error.status === 404 ? 403 : error.status).json({ error: 'invalid_revoke_submission' });
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  };
  app.post(`${ROOT}/revoke`, member, tenantContext, ownerAdmin, revokeHandler(false));
  app.post(`${ROOT}/revoke/input`, member, existingTenantContext, ownerAdmin, revokeHandler(true));
}
