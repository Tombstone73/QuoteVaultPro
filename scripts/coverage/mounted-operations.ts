// Run via the check's isolated child process, never via server/index (which migrates and listens).
import express from 'express';
import { registerRoutes } from '../../server/routes';
import { registerEpsCallbackRoutes } from '../../server/routes/epsCallback.routes';
import { staffOperationsFor } from '../../server/operations';
import { expressTransports } from './express-transports.mjs';

const app = express();
registerEpsCallbackRoutes(app);
await registerRoutes(app);
// Fault injection only in the isolated census process. Do not replace the gateway,
// actor, registry, or any registrar. No handler is invoked and no socket listens.
if (process.argv.includes('--test-direct-mount')) app.post('/api/census-direct-mount-probe', (_req,res) => res.sendStatus(204));
const registry=staffOperationsFor(app);
const evidence = {contracts: registry.coverage().map(op=>({...op,kind:registry.kindOf(op.id)})), ...expressTransports(app)};
process.stdout.write('CENSUS_RESULT ' + JSON.stringify(evidence) + '\n', () => process.exit(0)); // session store timers
