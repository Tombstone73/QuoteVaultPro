import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {compositionTrace} from './composition-trace';
import {compositionSource} from './composition-source.mjs';
import {registerOrderRoutes} from '../../server/routes/orders.routes';
import {registerQuoteRoutes} from '../../server/routes/quotes.routes';
import {registerCustomerRoutes} from '../../server/routes/customers.routes';
import {registerCustomerRelationsRoutes} from '../../server/routes/customerRelations.routes';
import {registerMvpInvoicingRoutes} from '../../server/routes/mvpInvoicing.routes';
import {registerFulfillmentRoutes} from '../../server/routes/fulfillment.routes';
import {registerTimelineRoutes} from '../../server/routes/timeline.routes';
import {registerSearchRoutes} from '../../server/routes/search.routes';

test('normal native registrars bind every reachable investigation leaf to a separate staff handler',async()=>{
  const app=express(),g=()=>{},deps:any={isAuthenticated:g,tenantContext:g,isAdmin:g,isOwner:g,isAdminOrOwner:g,requireOrgOwnerAdmin:g};
  for(const register of [registerOrderRoutes,registerQuoteRoutes,registerCustomerRoutes,registerCustomerRelationsRoutes,registerMvpInvoicingRoutes,registerFulfillmentRoutes,registerTimelineRoutes,registerSearchRoutes])await register(app,deps);
  const observed=await compositionTrace(app);assert.deepEqual(observed.errors,[]);assert.deepEqual(observed.edges,compositionSource().edges);
  for(const dep of new Set(Object.values(observed.edges).flat()))assert.ok(observed.staff[dep]?.length,`missing HTTP witness: ${dep}`);
});
