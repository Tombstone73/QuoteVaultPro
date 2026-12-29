import { DEVELOPMENT_API_ORIGIN, PRODUCTION_API_ORIGIN } from '@shared/deploymentOrigins';
import { CHATGPT_V3_PILOT_ROOT } from '@shared/chatGptOAuthHandoff';

export const LIVE_SCOPE = 'business:read';
export const OFFLINE_SCOPE = 'offline_access';
export const LIVE_OAUTH_SCOPES = [LIVE_SCOPE, OFFLINE_SCOPE, 'openid', 'email', 'profile'] as const;
const LEGACY_CONNECTION_ROOT = '/api/ai/connections/chatgpt';
const LEGACY_ISSUER = 'https://eloquent-hamilton-ecxski62qx.projects.oryapis.com';
const LEGACY_CLIENT = 'a808d1a3-5566-4a9e-a4e6-38822606621d';
const LEGACY_CALLBACK = 'https://chatgpt.com/connector/oauth/LVeaLsCbAAN2';

const main = {
  railwayEnvironment: 'production',
  railwayEnvironmentId: '765ab7ad-070a-4b34-b62c-45c219035224',
  railwayServiceId: 'df32a2bf-a180-4d61-b4ef-0278b2108614',
  flag: 'MCP_MAIN_ENABLED',
  prefix: 'ORY_MAIN_',
  apiOrigin: PRODUCTION_API_ORIGIN,
  webOrigin: 'https://www.printershero.com',
  path: '/mcp',
  connectionRoot: LEGACY_CONNECTION_ROOT,
  name: 'Live PH V3',
} as const;
const pilot = {
  railwayEnvironment: 'development',
  railwayEnvironmentId: 'fd7aa163-90bc-49f2-ba9b-5b62bbe0283f',
  railwayServiceId: '31b4da75-c583-4f1b-bcb9-39c130cd716e',
  flag: 'MCP_V3_DEV_ENABLED',
  prefix: 'ORY_V3_DEV_',
  apiOrigin: DEVELOPMENT_API_ORIGIN,
  webOrigin: 'https://dev.printershero.com',
  path: '/mcp-v3',
  connectionRoot: CHATGPT_V3_PILOT_ROOT,
  name: 'PH V3 DEV Pilot',
} as const;

export function getLiveReadConfig(env: NodeJS.ProcessEnv = process.env) {
  const profile = env.RAILWAY_ENVIRONMENT_NAME?.toLowerCase() === main.railwayEnvironment ? main : pilot;
  if (env[profile.flag] !== 'true' || env.RAILWAY_ENVIRONMENT_NAME?.toLowerCase() !== profile.railwayEnvironment ||
      env.RAILWAY_ENVIRONMENT_ID !== profile.railwayEnvironmentId || env.RAILWAY_SERVICE_ID !== profile.railwayServiceId ||
      env.APP_ENV !== profile.railwayEnvironment || env.APP_PUBLIC_WEB_ORIGIN !== profile.webOrigin) return null;

  const issuer = env[profile.prefix + 'ISSUER'];
  const clientId = env[profile.prefix + 'CHATGPT_CLIENT_ID'];
  const redirectUri = env[profile.prefix + 'CHATGPT_REDIRECT_URI'];
  const apiKey = env[profile.prefix + 'API_KEY']?.trim();
  const other = profile === main ? pilot : main;
  if (!issuer || !clientId || clientId.trim() !== clientId || !apiKey || !redirectUri) return null;
  if ([LEGACY_ISSUER, env.MCP_DEV_ISSUER, env[other.prefix + 'ISSUER']].includes(issuer) ||
      [LEGACY_CLIENT, env.ORY_CHATGPT_CLIENT_ID, env[other.prefix + 'CHATGPT_CLIENT_ID']].includes(clientId) ||
      [env.ORY_DEV_API_KEY, env[other.prefix + 'API_KEY']].includes(apiKey)) return null;
  // A stable ChatGPT callback can be shared by independently registered clients
  // only when their providers support issuer identification.
  if (redirectUri === LEGACY_CALLBACK || redirectUri === env.ORY_CHATGPT_REDIRECT_URI ||
      (redirectUri === env[other.prefix + 'CHATGPT_REDIRECT_URI'] &&
        redirectUri !== 'https://chatgpt.com/connector_platform_oauth_redirect')) return null;

  try {
    const provider = new URL(issuer);
    if (provider.origin !== issuer || provider.protocol !== 'https:' ||
        !/^[a-z][a-z0-9-]*\.projects\.oryapis\.com$/.test(provider.host)) return null;
    if (!/^https:\/\/chatgpt\.com\/(?:connector\/oauth\/[A-Za-z0-9_-]+|connector_platform_oauth_redirect)$/.test(redirectUri)) return null;
    return {
      ...profile, issuer, clientId, redirectUri, apiKey,
      apiBaseUrl: issuer,
      oryApiKey: apiKey,
      resource: profile.apiOrigin + profile.path,
      jwks: issuer + '/.well-known/jwks.json',
      introspection: issuer + '/admin/oauth2/introspect',
      tokenEndpointAuthMethod: 'client_secret_basic' as const,
    };
  } catch { return null; }
}

export type LiveReadConfig = NonNullable<ReturnType<typeof getLiveReadConfig>>;
