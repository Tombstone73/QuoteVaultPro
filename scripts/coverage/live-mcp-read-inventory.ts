// Isolated registration census. No listeners, business calls, or real database credentials.
import express from 'express';

for (const key of Object.keys(process.env)) {
  if (/^(MCP_|ORY_|RAILWAY_|AUTH_|APP_|DATABASE_URL$|SESSION_SECRET$)/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  NODE_ENV: 'production', AUTH_PROVIDER: 'standard', WORKERS_ENABLED: 'false',
  DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/inventory',
  SESSION_SECRET: 'inventory-fixture-only', DOTENV_CONFIG_PATH: '__nonexistent_inventory_env__',
  MCP_MAIN_ENABLED: 'true', RAILWAY_ENVIRONMENT_NAME: 'production',
  RAILWAY_ENVIRONMENT_ID: '765ab7ad-070a-4b34-b62c-45c219035224', RAILWAY_SERVICE_ID: 'df32a2bf-a180-4d61-b4ef-0278b2108614',
  APP_ENV: 'production', APP_PUBLIC_WEB_ORIGIN: 'https://www.printershero.com',
  ORY_MAIN_ISSUER: 'https://inventory-main.projects.oryapis.com',
  ORY_MAIN_CHATGPT_CLIENT_ID: 'inventory-fixture-client',
  ORY_MAIN_CHATGPT_REDIRECT_URI: 'https://chatgpt.com/connector/oauth/inventory-fixture',
  ORY_MAIN_API_KEY: 'inventory-fixture-only',
});

const { registerRoutes } = await import('../../server/routes');
const { staffOperationsFor } = await import('../../server/operations');
const app = express();
await registerRoutes(app);
const registry = staffOperationsFor(app);
const inventory = registry.coverage().map(({ id, transports }) => ({
  id, kind: registry.kindOf(id), disposition: registry.mcpReadDisposition(id), transports,
})).sort((a, b) => a.id.localeCompare(b.id));
process.stdout.write('MCP_INVENTORY ' + JSON.stringify(inventory) + '\n', () => process.exit(0));
