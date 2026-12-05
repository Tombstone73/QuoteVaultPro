/**
 * stripe.routes.ts
 *
 * Stripe Connect integration routes extracted from server/routes.ts.
 *
 * Routes:
 *   GET  /api/integrations/stripe/status
 *   POST /api/integrations/stripe/connect
 *   POST /api/integrations/stripe/disconnect
 *
 * Placement: server/routes/stripe.routes.ts
 * Registered by: server/routes.ts via registerStripeRoutes
 */

import type { Express } from "express";
import { and, eq, sql } from "drizzle-orm";
import { integrationConnections, auditLogs, organizationPaymentSettings, organizations } from "@shared/schema";
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { z } from 'zod';
import { defineStaffProtected, staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { fingerprint } from '../operations/readEvidence';
import { paymentReadinessCheck } from '../operations/paymentReadiness';
import { stripeReadinessReceipt } from '../operations/staffBatchReceipt';
import { db } from "../db";
import { getRequestOrganizationId } from "../tenantContext";
import { assertStripeServerConfig } from "../lib/stripe";
import { stripeConnect, connectBrowserHandoff } from '../operations/stripeConnect';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { prepareStripeReadiness, type StripeReadinessSource } from "../services/stripeReadiness.service";
import { getStripePlatformBrowserConfig } from "../services/stripeRuntimeConfig.service";

export function registerStripeRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdminOrOwner: any;
    readinessSource?: StripeReadinessSource;
  },
): void {
  const { isAuthenticated, tenantContext, isAdminOrOwner } = middleware;

  // ==================== Stripe (Connect) Integration Routes ====================
  // Per-organization Stripe Connect accounts (no tenant secret keys).

  const operations = staffOperationsFor(app);
  paymentReadinessCheck(app,[isAuthenticated,tenantContext],{id:'payments.stripe.connection_status', path:'/api/integrations/stripe/status',
    summary:'Check current Stripe connection readiness; may retrieve the linked account from Stripe.',
    async prepare(org, tx) {
      const prepared = await prepareStripeReadiness(org, tx,middleware.readinessSource);
      const platformBrowserConfig = getStripePlatformBrowserConfig();
      const browserConfig = platformBrowserConfig.ok ? {available:true,mode:platformBrowserConfig.data.mode} : {available:false,code:platformBrowserConfig.code};
      return {...prepared,target:[prepared.target,browserConfig],local:{...prepared.local,browserAvailable:browserConfig.available},finish:async()=>{
        const readiness=await prepared.finish();return {
          ...readiness,
          mode: readiness.serverMode,
          browserConfig,
      };}};
    },
    project: s => stripeReadinessReceipt({mode:s.mode, serverConfigured:s.serverConfigured, connected:s.connected, detailsSubmitted:s.detailsSubmitted,
      chargesEnabled:s.chargesEnabled, payoutsEnabled:s.payoutsEnabled, modeMismatch:s.modeMismatch,
      readyForTestPayments:s.readyForTestPayments, readyForProductionPayments:s.readyForProductionPayments,
      readyForPayments:s.readyForPayments, browserAvailable:s.browserConfig.available, status:s.status}),
  });

  operations.register(stripeConnect);
  app.post('/api/integrations/stripe/connect', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    res.set('Cache-Control','no-store');
    try {
      const actor=staffActorFromRequest(req);
      const ticket=await withOperationalEventScope(()=>db.transaction(tx=>operations.execute(stripeConnect.id,actor,req.body ?? {},tx),{isolationLevel:'serializable'})) as {submissionId:string};
      const data=await connectBrowserHandoff(actor,ticket.submissionId);
      // The general JSON response logger must never capture this bearer credential.
      return res.type('application/json').send(JSON.stringify({success:true,data}));
    } catch (error) {
      return res.status(error instanceof StaffOperationError ? error.status : 503).json({success:false,error:error instanceof StaffOperationError ? error.message : 'Stripe onboarding unavailable.'});
    }
  });

  const disconnect = defineStaffProtected({
    id: 'payments.disconnectStripe', version: '1', description: 'Disconnect the shop from Stripe locally without closing the external account.',
    transports: [{ method: 'POST', path: '/api/integrations/stripe/disconnect' }], input: z.object({}).strict(),
    available: actor => hasAdminOrOwnerOperationalRole(actor.organizationRole), authorize: () => {},
    effects: ['Clear the local Stripe account connection and disable Stripe payments', 'Clear the default provider only if it is Stripe; record an audit entry'],
    async preview({organizationId}, _input, tx) {
      const runner = tx ?? db;
      // At confirmation also protect the absence of a child row against a concurrent initial link/configuration.
      if (tx) await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId)).for('update', { noWait: true });
      const conn = runner.select({ account: integrationConnections.externalAccountId, status: integrationConnections.status, mode: integrationConnections.mode, updated: integrationConnections.updatedAt })
        .from(integrationConnections).where(and(eq(integrationConnections.organizationId, organizationId), eq(integrationConnections.provider, 'stripe')));
      const config = runner.select({ provider: organizationPaymentSettings.provider, enabled: organizationPaymentSettings.stripeEnabled })
        .from(organizationPaymentSettings).where(eq(organizationPaymentSettings.organizationId, organizationId));
      const [connection] = await (tx ? conn.for('update') : conn);
      const [settings] = await (tx ? config.for('update') : config);
      return { summary: 'Disconnect Stripe for this organization', revision: fingerprint([organizationId, connection, settings]),
        details: { accountLinked: !!connection?.account, accountSuffix: connection?.account?.slice(-4) ?? null, mode: connection?.mode ?? null,
          stripeEnabled: settings?.enabled ?? false, clearsDefaultProvider: settings?.provider === 'stripe' } };
    },
    async execute({organizationId, userId, email}, _input, tx) {
      const now = new Date();
      await tx.insert(integrationConnections).values({
        organizationId, provider: 'stripe', status: 'disconnected',
        mode: assertStripeServerConfig().mode === 'live' ? 'live' : 'test',
        lastError: null, disconnectedAt: now, updatedAt: now, createdAt: now,
      }).onConflictDoUpdate({
        target: [integrationConnections.organizationId, integrationConnections.provider],
        set: { externalAccountId: null, status: 'disconnected', lastError: null, disconnectedAt: now, updatedAt: now },
      });
      await tx.update(organizationPaymentSettings).set({
        stripeEnabled: false,
        provider: sql`CASE WHEN ${organizationPaymentSettings.provider} = 'stripe' THEN 'none' ELSE ${organizationPaymentSettings.provider} END`,
        updatedAt: now,
      }).where(eq(organizationPaymentSettings.organizationId, organizationId));
      await tx.insert(auditLogs).values({
        organizationId, userId, userName: email, actionType: 'stripe.disconnect', entityType: 'organization',
        entityId: organizationId, entityName: organizationId, description: 'Stripe disconnected for organization', createdAt: now,
      });
      return { success: true };
    },
  });
  operations.register(disconnect);
  app.post('/api/integrations/stripe/disconnect', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const actor = staffActorFromRequest(req);
      return res.json(await db.transaction(tx => operations.execute(disconnect.id, actor, req.body ?? {}, tx)));
    } catch (error: any) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,error:error.message});
      console.error('[Stripe Disconnect] Error:', { organizationId: getRequestOrganizationId(req), message: String(error?.message || error) });
      return res.status(500).json({ success: false, error: 'Failed to disconnect Stripe' });
    }
  });
}
