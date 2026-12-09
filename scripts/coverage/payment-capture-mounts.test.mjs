import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {census} from './staff-surface.mjs';
import {classify,compare} from './check-staff-surface.mjs';
import {reviewedHandler} from './reviewed-handlers.mjs';

test('factory instances, capture guards and record actions follow actual handler attachments',()=>{
  const root=fileURLToPath(new URL('../../',import.meta.url)),run=overrides=>census(root,overrides,{semantic:true});
  const readiness='server/operations/paymentReadiness.ts',ups='server/routes/fulfillment.routes.ts',qb='server/routes/quickbooksRecord.routes.ts';
  const source=file=>fs.readFileSync(new URL('../../'+file,import.meta.url),'utf8');
  const base=run(),sites=base.routes.filter(r=>r.boundAt&&r.at.startsWith(readiness+':')||r.allocation&&r.at.startsWith(ups+':')&&r.path.endsWith('/capture'));
  assert.equal(sites.length,9);assert.equal(sites.filter(r=>r.expectedStack.includes('requireOrgOwnerAdmin')).length,3);
  const diag=base.routes.find(r=>r.path==='/api/debug/user-customer-linkage');assert.equal(classify(diag)[0],'business-candidate');assert.equal(diag.developmentOnly,true);
  assert.equal(reviewedHandler('server/routes/debug.routes.ts',diag).definition.id,'organization.diagnostics');
  const altered=run(new Map([[readiness,source(readiness).replace('app.post(checkPath,','app.post(options.path,')],[ups,source(ups).replace('app.post(`${form.path}/capture`','other.post(`${form.path}/capture`')],[qb,source(qb).replace("handle('invoice_queue')","handle('payment_sync')")]]));
  assert.equal(altered.routes.filter(r=>r.boundAt&&r.path.endsWith('/checks')).length,0);assert.ok(altered.issues.some(s=>s.includes('other.post')));
  const mutated=altered.routes.find(r=>r.at.startsWith(qb+':')&&r.path.endsWith('/qb/queue'));assert.equal(reviewedHandler(qb,mutated).definition,undefined);
  const m={paths:sites.map(r=>r.method+' '+r.path),contracts:[],unresolved:[],runtimeSites:sites.map(r=>({transport:r.method+' '+r.path,at:r.allocation,stack:r.expectedStack}))};
  const gaps=compare(altered,m).integrityErrors;for(const site of sites.filter(r=>r.path.endsWith('/checks')||r.path.endsWith('/capture')))assert.ok(gaps.some(e=>e.includes('missing from source census: '+site.method+' '+site.path)));
});
