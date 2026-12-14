import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import { responses, routes } from './fixtures.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const origin = 'http://127.0.0.1:4206';
const htmlRoutes = new Set(['/', '/orders', '/portal', '/vendors/qa-vendor', '/settings/appearance', '/settings/integrations/quickbooks-sync-queue', ...routes.map(({ pathname }) => pathname)]);
const policy = "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export async function startFixture(fixtureOrigin = origin, entry = '/e2e/local-workspace-tabs/app-fixture.tsx', extraHtmlRoutes = [], forwardApi) {
  const server = await createServer({
    configFile: false,
    envFile: false,
    root,
    plugins: [react(), {
      name: 'local-workspace-width-fixture',
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          const url = new URL(req.url, fixtureOrigin);
          const { pathname } = url;
          if (req.headers.host !== new URL(fixtureOrigin).host) {
            res.writeHead(403).end();
            return;
          }
          if (pathname.startsWith('/api/')) {
            if (forwardApi?.(req, res, url)) return;
            const portal = req.headers.cookie?.includes('workspace-width-profile=portal');
            const response = req.method === 'GET' ? responses(pathname, portal) : undefined;
            res.writeHead(req.method !== 'GET' ? 405 : response === undefined ? 404 : 200, {
              'Content-Type': 'application/json', 'Cache-Control': 'no-store',
            }).end(JSON.stringify(response ?? { message: `No synthetic response for ${req.method} ${pathname}` }));
            return;
          }
          if ((htmlRoutes.has(pathname) || extraHtmlRoutes.includes(pathname)) && req.method === 'GET') {
            res.setHeader('Content-Type', 'text/html');
            res.setHeader('Content-Security-Policy', policy);
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Set-Cookie', `workspace-width-profile=${pathname === '/portal' ? 'portal' : 'staff'}; Path=/; HttpOnly; SameSite=Strict`);
            res.end(await vite.transformIndexHtml(pathname, `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Local workspace width fixture</title></head><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`));
            return;
          }
          next();
        });
      },
    }],
    resolve: { alias: { '@': path.join(root, 'client/src'), '@shared': path.join(root, 'shared'), '@assets': path.join(root, 'attached_assets') } },
    define: {
      __APP_IDLE_TIMEOUT_MS__: JSON.stringify(''),
      'import.meta.env.VITE_API_BASE_URL': JSON.stringify(''),
      'import.meta.env.VITE_OBJECTS_BASE_URL': JSON.stringify(''),
      'import.meta.env.VITE_PUBLIC_APP_ENV': JSON.stringify('local'),
    },
    optimizeDeps: { entries: [entry.slice(1)] },
    server: { host: '127.0.0.1', port: Number(new URL(fixtureOrigin).port), strictPort: true, fs: { allow: [root] } },
  });
  await server.listen();
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startFixture();
  console.log(`Synthetic local workspace width preview: ${origin}/materials`);
}
