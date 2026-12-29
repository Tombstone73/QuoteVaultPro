import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { z } from 'zod';
import { getLiveReadConfig, type LiveReadConfig } from '../services/mcp/liveReadConfig';
import { trustedChatGptClient, validChatGptRequest } from '../services/mcp/oryDevOAuth';
import { defineStaffProtected, defineStaffRead, staffOperationsFor } from '../operations';

const getUser = jest.fn(async () => ({ id: 'employee', accountType: 'INTERNAL_USER' }));
jest.unstable_mockModule('../db', () => ({ db: { select: () => { throw Error('Unexpected database read'); } } }));
jest.unstable_mockModule('../storage', () => ({ storage: { getUser } }));
jest.unstable_mockModule('../tenantContext', () => ({ getRequestOrganizationId: (req: { organizationId: string }) => req.organizationId }));
jest.unstable_mockModule('../services/bugReports/readSharedBugReport', () => ({
  readSharedBugReport: jest.fn(), mayReadBugReports: (role: string) => ['admin', 'owner'].includes(role),
}));

const mainEnv = {
  MCP_MAIN_ENABLED: 'true', RAILWAY_ENVIRONMENT_NAME: 'production',
  RAILWAY_ENVIRONMENT_ID: '765ab7ad-070a-4b34-b62c-45c219035224', RAILWAY_SERVICE_ID: 'df32a2bf-a180-4d61-b4ef-0278b2108614',
  APP_ENV: 'production', APP_PUBLIC_WEB_ORIGIN: 'https://www.printershero.com',
  ORY_MAIN_ISSUER: 'https://test-main.projects.oryapis.com',
  ORY_MAIN_CHATGPT_CLIENT_ID: 'fixture-main-client',
  ORY_MAIN_CHATGPT_REDIRECT_URI: 'https://chatgpt.com/connector/oauth/fixture-main',
  ORY_MAIN_API_KEY: 'fixture-main',
};
const pilotEnv = {
  MCP_V3_DEV_ENABLED: 'true', RAILWAY_ENVIRONMENT_NAME: 'Development',
  RAILWAY_ENVIRONMENT_ID: 'fd7aa163-90bc-49f2-ba9b-5b62bbe0283f', RAILWAY_SERVICE_ID: '31b4da75-c583-4f1b-bcb9-39c130cd716e',
  APP_ENV: 'development', APP_PUBLIC_WEB_ORIGIN: 'https://dev.printershero.com',
  ORY_V3_DEV_ISSUER: 'https://test-pilot.projects.oryapis.com',
  ORY_V3_DEV_CHATGPT_CLIENT_ID: 'fixture-pilot-client',
  ORY_V3_DEV_CHATGPT_REDIRECT_URI: 'https://chatgpt.com/connector/oauth/fixture-pilot',
  ORY_V3_DEV_API_KEY: 'fixture-pilot',
};
const main = getLiveReadConfig(mainEnv)!;
const pilot = getLiveReadConfig(pilotEnv)!;
const originalFetch = globalThis.fetch;
const now = () => Math.floor(Date.now() / 1000);
const tokenScope = 'business:read offline_access';
const profiles = [main, pilot];
const app = express();
let keys: Awaited<ReturnType<typeof generateKeyPair>>[];
const tokens = new Map<string, Record<string, unknown>>();
let member = true;
let providerAvailable = true;
let registryMembership = true;
const run = jest.fn(async (_actor: unknown, input: { view?: string }) =>
  ({ name: 'Sample order', view: input.view, storageKey: 'private', refresh_token: 'private', file: 'https://files.example/?X-Amz-Signature=private' }));
const execute = jest.fn();

beforeAll(async () => {
  keys = await Promise.all(profiles.map(() => generateKeyPair('RS256')));
  const jwks = await Promise.all(keys.map(async ({publicKey}) => ({ keys: [{ ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256' }] })));
  globalThis.fetch = async (input, init) => {
    const index = profiles.findIndex(profile => String(input).startsWith(profile.issuer + '/'));
    if (index === -1) throw Error('Unexpected external request');
    const profile = profiles[index];
    if (String(input) === profile.jwks) return Response.json(jwks[index]);
    expect(String(input)).toBe(profile.introspection);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + profile.oryApiKey);
    if (!providerAvailable) return new Response('', { status: 503 });
    const token = (init?.body as URLSearchParams).get('token') ?? '';
    return Response.json(tokens.get(token) ?? { active: false });
  };
  const { registerMcpBugReportRoutes } = await import('../routes/mcpBugReports.routes');
  app.use(express.json());
  const registry = staffOperationsFor(app);
  registry.useMembershipCheck(async () => registryMembership);
  const { registerProductEditorStaffOperations } = await import('../services/products/productEditorStaffOperations');
  registerProductEditorStaffOperations(app);
  registry.register(defineStaffRead({
    id: 'orders.v3_fixture', description: 'Fixture read.', transports: [{ method: 'GET', path: '/api/fixture' }],
    input: z.object({ view: z.string().optional() }).strict(),
    mcpRead: { input: z.object({ view: z.literal('summary').default('summary') }).strict() },
    available: actor => actor.permissions.includes('assistant.internal_staff'), authorize: actor => {
      if (actor.organizationId !== 'org_1') throw Error('Cross-tenant read');
    }, read: run,
  }));
  registry.register(defineStaffRead({
    id: 'orders.v3_withheld', description: 'Unreviewed read.', transports: [{ method: 'GET', path: '/api/withheld' }],
    input: z.object({}).strict(), available: () => true, authorize: () => {}, read: run,
  }));
  registry.register(defineStaffProtected({
    id: 'orders.v3_mutation', description: 'Fixture mutation.', version: '1', effects: ['Changes a fixture.'],
    transports: [{ method: 'POST', path: '/api/fixture' }], input: z.object({}).strict(),
    available: () => true, authorize: () => {}, preview: () => ({ revision: '1', summary: 'Fixture', details: {} }), execute,
  }));
  for (const profile of profiles) registerMcpBugReportRoutes(app, (req, res, next) => {
    if (!member || req.headers['x-organization-id'] !== 'org_1') return res.sendStatus(403);
    req.organizationId = 'org_1';
    req.orgRole = 'owner';
    next();
  }, profile);
});

afterAll(() => { globalThis.fetch = originalFetch; });
beforeEach(() => { tokens.clear(); run.mockClear(); execute.mockClear(); member = true; providerAvailable = true; registryMembership = true; });

async function bearer(profile: LiveReadConfig, options: { audience?: string | string[]; clientId?: string; scope?: string; expires?: number } = {}) {
  const exp = options.expires ?? now() + 300;
  const client_id = options.clientId ?? profile.clientId;
  const scope = options.scope ?? tokenScope;
  const aud = options.audience ?? profile.resource;
  const ext = { ph_user_id: 'employee', ph_org_id: 'org_1' };
  const token = await new SignJWT({ client_id, scope, ext })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(profile.issuer).setSubject('employee')
    .setExpirationTime(exp).setAudience(aud).sign(keys[profiles.indexOf(profile)].privateKey);
  tokens.set(token, { active: true, client_id, scope, exp, aud: [profile.resource], sub: 'employee', ext });
  return token;
}

function call(profile: LiveReadConfig, token: string, name = 'ph_read', args = { name: 'orders.v3_fixture' } as Record<string, unknown>) {
  const req = request(app).post(profile.path).set('Host', new URL(profile.apiOrigin).host)
    .set('Accept', 'application/json, text/event-stream');
  if (token) req.set('Authorization', 'Bearer ' + token);
  return req.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
}

describe('Live PH V3 production and pilot profiles', () => {
  it('is disabled by default and rejects swapped identities, incomplete config and a copied legacy issuer', () => {
    expect(main.resource).toBe('https://api.printershero.com/mcp');
    expect(pilot.resource).toBe('https://api-dev.printershero.com/mcp-v3');
    for (const env of [{ ...mainEnv, MCP_MAIN_ENABLED: 'false' }, { ...mainEnv, ORY_MAIN_API_KEY: undefined },
      { ...mainEnv, APP_ENV: 'development' },
      { ...mainEnv, RAILWAY_SERVICE_ID: pilotEnv.RAILWAY_SERVICE_ID }, { ...mainEnv, ORY_V3_DEV_ISSUER: mainEnv.ORY_MAIN_ISSUER },
      { ...mainEnv, ORY_MAIN_ISSUER: 'https://eloquent-hamilton-ecxski62qx.projects.oryapis.com' }]) {
      expect(getLiveReadConfig(env)).toBeNull();
    }
  });

  it('requires a confidential, resource-bound client and explicit offline consent', () => {
    const client = { client_id: main.clientId, redirect_uris: [main.redirectUri], audience: [main.resource],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'client_secret_basic' };
    const url = new URL('/oauth2/auth', main.issuer);
    url.search = new URLSearchParams({ response_type: 'code', redirect_uri: main.redirectUri, code_challenge_method: 'S256',
      code_challenge: 'fixture', resource: main.resource }).toString();
    const challenge = { client, request_url: url.href, requested_scope: ['business:read', 'offline_access'], requested_resources: [main.resource] };
    expect(validChatGptRequest(challenge as Parameters<typeof validChatGptRequest>[0], main, true)?.scopes).toEqual(['business:read', 'offline_access']);
    expect(validChatGptRequest({ ...challenge, requested_scope: ['business:read'] } as Parameters<typeof validChatGptRequest>[0], main, true)).toBeNull();
    expect(trustedChatGptClient({ ...client, token_endpoint_auth_method: 'none' }, main)).toBe(false);
    expect(trustedChatGptClient({ ...client, audience: [pilot.resource] }, main)).toBe(false);
  });

  it('discovers and reads only authorized reviewed registry contracts, with bounded external inputs and outputs', async () => {
    const token = await bearer(main);
    const discovery = await call(main, token, 'ph_discover_reads', {});
    expect(discovery.text).toContain('orders.v3_fixture');
    expect(discovery.text).not.toMatch(/orders\.v3_(withheld|mutation)/);
    expect((await call(main, token, 'ph_inspect_read')).text).toContain('"const":"summary"');
    const result = await call(main, token);
    expect(result.text).toContain('Sample order');
    expect(result.text).not.toMatch(/storageKey|refresh_token|Amz-Signature/);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org_1', userId: 'employee' }), { view: 'summary' }, 'mcp');
    expect((await call(main, token, 'ph_read', { name: 'orders.v3_fixture', arguments: { view: 'full' } })).text).toContain('invalid_arguments');
    expect((await call(main, token, 'ph_read', { name: 'orders.v3_mutation' })).text).toContain('unavailable');
    expect(execute).not.toHaveBeenCalled();
    registryMembership = false;
    expect((await call(main, token, 'ph_discover_reads', {})).text).not.toContain('orders.v3_fixture');
    expect((await call(main, token)).text).toContain('unavailable');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('fails closed on wrong environment, client, scope, tenant, revoked tokens or unavailable Ory', async () => {
    const token = await bearer(main);
    await call(pilot, token).expect(401);
    await call(main, await bearer(pilot)).expect(401);
    await call(main, await bearer(main, { audience: [main.resource, pilot.resource] })).expect(401);
    await call(main, await bearer(main, { clientId: pilot.clientId })).expect(401);
    const denied = await call(main, await bearer(main, { scope: 'openid' })).expect(403);
    expect(denied.headers['www-authenticate']).toContain('insufficient_scope');
    member = false;
    await call(main, token).expect(403);
    member = true;
    tokens.set(token, { active: false });
    await call(main, token).expect(401);
    providerAvailable = false;
    const outage = await call(main, token).expect(503);
    expect(outage.headers['www-authenticate']).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it('returns a refreshable HTTP challenge at access expiry and accepts successive renewed access tokens', async () => {
    const expired = await call(pilot, await bearer(pilot, { expires: now() - 1 })).expect(401);
    expect(expired.headers['www-authenticate']).toContain('oauth-protected-resource/mcp-v3');
    expect(expired.headers['www-authenticate']).toContain('error="invalid_token"');
    const renewed = await bearer(pilot);
    expect((await call(pilot, renewed)).text).toContain('Sample order');
    tokens.delete(renewed);
    await call(pilot, renewed).expect(401);
    expect((await call(pilot, await bearer(pilot, { expires: now() + 600 }))).text).toContain('Sample order');
  });

  it('only advertises and accepts the summary view of native product configurations', async () => {
    const token = await bearer(pilot);
    const inspect = await call(pilot, token, 'ph_inspect_read', {name:'products.live_configuration'}).expect(200);
    expect(inspect.text).toContain('products.live_configuration');
    expect(inspect.text).toContain('const');
    expect(inspect.text).toContain('summary');
    const read = await call(pilot, token, 'ph_read', {name:'products.live_configuration',arguments:{productId:'fixture',view:'tree'}}).expect(200);
    expect(read.text).toContain('invalid_arguments');
  });

  it('releases only bounded product pricing and option summary fields', async () => {
    const { projectMcpProductConfiguration } = await import('../services/products/productEditorStaffOperations');
    const choices = Array.from({length: 8}, (_, value) => ({ value, label: 'Size ' + value, priced: true, privateValue: 'omit' }));
    const data = {
      productId: 'product', name: 'Product',
      pricingSource: { engine: 'pricingFormula', formulaId: 'formula-id', manualFormula: 'w * h', privateConfig: 'omit' },
      active: {
        id: 'active', formula: 'w * h', base: { perPieceCents: 250, privateValue: 'omit' },
        matrix: { axes: ['size'], rows: 8, unit: 'per_piece', values: ['omit'] },
        groups: [], inputCount: 1, inputs: [{id:'size',selectionKey:'size',choiceCount:8,choices,defaultValue:{privateValue:'omit'}}],
        treeJson: { privateValue: 'omit' },
      },
      draft: null,
    };
    const summary = projectMcpProductConfiguration(data,{});
    expect(JSON.stringify(summary)).not.toContain('omit');
    expect(summary.active).toMatchObject({
      base: {perPieceCents:250}, matrix: {axes:['size'],rows:8}, inputs: [{choiceCount:8,nextChoiceOffset:4,defaultValue:null}],
    });
    expect(summary.active?.inputs[0].choices).toHaveLength(4);
    expect(projectMcpProductConfiguration(data,{inputKey:'size'}).active?.inputs[0].choices).toHaveLength(8);
  });
});
