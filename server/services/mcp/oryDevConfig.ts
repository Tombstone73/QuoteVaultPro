import { getMcpDevConfig } from "../../routes/mcpBugReports.routes";
import { DEVELOPMENT_API_ORIGIN } from "@shared/deploymentOrigins";

export type OryDevConfig = {
  apiBaseUrl: string;
  apiKey: string;
  redirectUri: string;
  clientId: string;
  resource: string;
  issuer: string;
  webOrigin: string;
  tokenEndpointAuthMethod?: 'client_secret_basic';
};

/** The PH consent bridge is absent until the DEV resource server and Ory are fully configured. */
export function getOryDevConfig(env: NodeJS.ProcessEnv = process.env): OryDevConfig | null {
  const mcp = getMcpDevConfig(env);
  if (!mcp) return null;
  try {
    const apiBase = new URL(env.ORY_DEV_API_BASE_URL ?? "");
    const redirect = new URL(env.ORY_CHATGPT_REDIRECT_URI ?? "");
    const web = new URL(env.APP_PUBLIC_WEB_ORIGIN ?? "");
    if (apiBase.protocol !== "https:" || apiBase.username || apiBase.password || apiBase.search || apiBase.hash || apiBase.pathname !== "/") return null;
    if (apiBase.origin !== new URL(mcp.issuer).origin || !env.ORY_DEV_API_KEY?.trim()) return null;
    if (new URL(mcp.resource).origin !== DEVELOPMENT_API_ORIGIN) return null;
    if (redirect.origin !== "https://chatgpt.com" ||
        !/^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(redirect.pathname) ||
        redirect.search || redirect.hash) return null;
    if (web.origin !== "https://dev.printershero.com") return null;
    return { apiBaseUrl: apiBase.origin, apiKey: env.ORY_DEV_API_KEY, redirectUri: redirect.href, clientId: mcp.clientId,
      resource: mcp.resource, issuer: mcp.issuer, webOrigin: web.origin };
  } catch { return null; }
}
