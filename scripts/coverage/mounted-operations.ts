// Run via the check's isolated child process, never via server/index (which migrates and listens).
import express from 'express';
import {tenantContext,existingTenantContext} from '../../server/tenantContext';
import {observedAttachmentStack} from './attachment-stack.mjs';
import { registerRoutes } from '../../server/routes';
import { registerEpsCallbackRoutes } from '../../server/routes/epsCallback.routes';
import { staffOperationsFor } from '../../server/operations';
import { expressTransports } from './express-transports.mjs';
import {mountedSelectors} from './mounted-selectors';
import {platformAuthority} from './platform-authority';
import {compositionTrace} from './composition-trace';
import {httpReadParity} from './http-read-parity';

const app = express();
// Capture actual Express route allocation independently of registry declarations.
const runtimeSites:{path:string;at:string;route:any}[]=[];
const router=express.Router as any,originalRoute=router.route;
router.route=function(this:any,path:any){const route=originalRoute.call(this,path);const stack=(new Error()).stack??'';
  const at=stack.replaceAll('\\','/').split('\n').map(s=>s.match(/\/(server\/(?:routes|operations|modules)\/[^():]+\.ts:\d+):\d+/)?.[1]).find(Boolean);
  if(at)for(const p of [path].flat())runtimeSites.push({path:p,at,route});return route;};
registerEpsCallbackRoutes(app);
await registerRoutes(app);
router.route=originalRoute;
// Fault injection only in the isolated census process. Do not replace the gateway,
// actor, registry, or any registrar. No handler is invoked and no socket listens.
if (process.argv.includes('--test-direct-mount')) app.post('/api/census-direct-mount-probe', (_req,res) => res.sendStatus(204));
const registry=staffOperationsFor(app);
const evidence = {contracts: registry.coverage().map(op=>({...op,kind:registry.kindOf(op.id)})), ...expressTransports(app),platformAuthority:await platformAuthority(app),selectors:await mountedSelectors(app),compositionTrace:await compositionTrace(app),httpReadParity:await httpReadParity(app),runtimeSites:runtimeSites.flatMap(s=>Object.keys(s.route.methods).map(method=>({transport:`${method.toUpperCase()} ${s.path}`,at:s.at,stack:observedAttachmentStack(s.route.stack,tenantContext,existingTenantContext)})))};
process.stdout.write('CENSUS_RESULT ' + JSON.stringify(evidence) + '\n', () => process.exit(0)); // session store timers
