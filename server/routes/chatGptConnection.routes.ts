import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler } from "express";
import { DEVELOPMENT_API_ORIGIN } from "@shared/deploymentOrigins";
import { CHATGPT_OAUTH_ROOT, isOryChallenge, parseChatGptOAuthContinuation } from "@shared/chatGptOAuthHandoff";
import { getRequestOrganizationId, getUserOrganizations } from "../tenantContext";
import { mayReadBugReports } from "../services/bugReports/readSharedBugReport";
import { getOryDevConfig, type OryDevConfig } from "../services/mcp/oryDevConfig";
import { oryDevApi, safeOryRedirect, trustedChatGptClient, validChatGptRequest } from "../services/mcp/oryDevOAuth";

const ROOT = "/api/ai/connections/chatgpt";
type ConsentSession = { challenge: string; token: string };
type PhSession = Request["session"] & { chatgptConsent?: ConsentSession };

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
function revokeToken(req: Request, grants: { consent_request_id?: string }[]): string | undefined {
  if (!grants.length || grants.some((grant) => !grant.consent_request_id)) return undefined;
  if (!req.sessionID || !process.env.SESSION_SECRET) throw new Error("Missing session configuration");
  const grantIds = grants.map((grant) => grant.consent_request_id).sort();
  return createHmac("sha256", process.env.SESSION_SECRET)
    .update(JSON.stringify(["chatgpt-revoke-v1", req.sessionID, actorId(req), getRequestOrganizationId(req), grantIds]))
    .digest("base64url");
}
function actorId(req: Request): string | null {
  const user = req.user as { id?: string; accountType?: string; mustSetPassword?: boolean } | undefined;
  return user?.id && user.accountType !== "PORTAL_CUSTOMER" && !user.mustSetPassword ? user.id : null;
}
function allowedActor(req: Request): boolean { return !!actorId(req) && mayReadBugReports(req.orgRole); }
function requestHandoff(req: Request) {
  try {
    return parseChatGptOAuthContinuation(new URL(req.originalUrl, DEVELOPMENT_API_ORIGIN).href, DEVELOPMENT_API_ORIGIN);
  } catch { return null; }
}
function sameOrigin(req: Request, config: OryDevConfig): boolean {
  return req.get("origin") === config.webOrigin && req.get("content-type")?.startsWith("application/json") === true;
}
function loginRedirect(handoffHref: string, config: OryDevConfig): string {
  return `${config.webOrigin}/login?returnTo=${encodeURIComponent(handoffHref)}`;
}

export function registerChatGptConnectionRoutes(app: Express, tenantContext: RequestHandler): void {
  const config = getOryDevConfig();
  if (!config) return;
  const activeConfig: OryDevConfig = config;
  const ory = oryDevApi(config);
  const member: RequestHandler = (req, res, next) => {
    if (req.headers["x-organization-id"]) return res.status(400).json({ error: "organization_header_not_allowed" });
    if (!req.isAuthenticated()) {
      if (req.method === "GET" && (req.path === `${CHATGPT_OAUTH_ROOT}/login` || req.path === `${CHATGPT_OAUTH_ROOT}/consent`)) {
        const handoff = requestHandoff(req);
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

  app.get(`${ROOT}/oauth/login`, member, tenantContext, ownerAdmin, async (req, res) => {
    const handoff = requestHandoff(req);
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

  app.get(`${ROOT}/oauth/consent`, member, tenantContext, ownerAdmin, async (req, res) => {
    const handoff = requestHandoff(req);
    const challenge = handoff?.operation === "consent" ? handoff.challenge : null;
    if (!challenge) return res.status(400).json({ error: "invalid_consent_challenge" });
    try {
      const { data } = await ory.getOAuth2ConsentRequest({ consentChallenge: challenge });
      const valid = validChatGptRequest(data, config, true);
      if (!valid || data.skip === true || data.subject !== actorId(req)) return res.status(403).json({ error: "untrusted_oauth_request" });
      if (req.get("accept")?.includes("text/html")) {
        return res.redirect(303, `${config.webOrigin}/settings/ai?chatgpt_consent=${encodeURIComponent(challenge)}`);
      }
      const csrfToken = token();
      session(req).chatgptConsent = { challenge, token: csrfToken };
      const organizationId = getRequestOrganizationId(req);
      const organization = (await getUserOrganizations(actorId(req)!)).find((item) => item.organizationId === organizationId);
      res.set("Cache-Control", "private, no-store");
      return res.json({ success: true, data: {
        clientName: "ChatGPT", organizationName: organization?.name ?? "Current organization",
        scopes: valid.scopes, resource: config.resource, csrfToken,
      } });
    } catch {
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  });

  app.post(`${ROOT}/oauth/consent`, member, tenantContext, ownerAdmin, async (req, res) => {
    const challenge = isOryChallenge(req.body?.consentChallenge) ? req.body.consentChallenge as string : null;
    const pending = session(req).chatgptConsent;
    if (!sameOrigin(req, config) || !challenge || pending?.challenge !== challenge ||
        !matchingToken(req.get("x-chatgpt-consent-csrf"), pending?.token) || typeof req.body?.approve !== "boolean") {
      return res.status(403).json({ error: "invalid_consent_submission" });
    }
    delete session(req).chatgptConsent;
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
      const destination = safeOryRedirect(response.data.redirect_to, config);
      if (!destination) return res.status(502).json({ error: "invalid_provider_redirect" });
      return res.json({ success: true, redirectTo: destination });
    } catch {
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  });

  async function currentGrants(userId: string, orgId: string) {
    const { data: sessions } = await ory.listOAuth2ConsentSessions({ subject: userId, pageSize: 250 });
    if (sessions.length === 250) throw new Error("Consent listing requires pagination");
    return sessions.filter((item) => {
      const context = item.context as { ph_org_id?: string; integration?: string } | undefined;
      return context?.ph_org_id === orgId && ["chatgpt_bug_report", "chatgpt_business_read"].includes(context.integration ?? "") &&
        item.grant_scope?.some((scope) => scope === "bug_reports:read" || scope === "business:read") && item.grant_access_token_audience?.includes(activeConfig.resource) &&
        trustedChatGptClient(item.consent_request?.client, activeConfig);
    });
  }

  app.get(`${ROOT}/status`, member, tenantContext, ownerAdmin, async (req, res) => {
    try {
      const grants = await currentGrants(actorId(req)!, getRequestOrganizationId(req));
      const csrfToken = revokeToken(req, grants);
      res.set("Cache-Control", "private, no-store");
      return res.json({ success: true, data: { providerConfigured: true, authorizationGranted: grants.length > 0,
        pluginInstallation: "unknown", scope: grants.some((item) => item.grant_scope?.includes("business:read")) ? "business:read" : "bug_reports:read",
        resource: config.resource, csrfToken } });
    } catch {
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  });

  app.post(`${ROOT}/revoke`, member, tenantContext, ownerAdmin, async (req, res) => {
    const supplied = req.get("x-chatgpt-revoke-csrf");
    if (!sameOrigin(req, config) || !supplied) {
      return res.status(403).json({ error: "invalid_revoke_submission" });
    }
    try {
      const grants = await currentGrants(actorId(req)!, getRequestOrganizationId(req));
      if (!matchingToken(supplied, revokeToken(req, grants))) {
        return res.status(403).json({ error: "invalid_revoke_submission" });
      }
      for (const grant of grants) {
        await ory.revokeOAuth2ConsentSessions({ subject: actorId(req)!, consentRequestId: grant.consent_request_id });
      }
      return res.json({ success: true, data: { authorizationGranted: false, pluginInstallation: "unknown" } });
    } catch {
      return res.status(503).json({ error: "oauth_provider_unavailable" });
    }
  });
}
