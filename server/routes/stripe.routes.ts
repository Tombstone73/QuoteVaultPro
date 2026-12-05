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
import { assertStripeServerConfig, getStripeClient } from "../lib/stripe";
import { prepareStripeReadiness, type StripeReadinessSource } from "../services/stripeReadiness.service";
import { getStripePlatformBrowserConfig } from "../services/stripeRuntimeConfig.service";

function getBaseOrigin(req: any): string {
  const origin = req?.headers?.origin;
  if (origin && typeof origin === 'string') return origin;
  const proto = req.protocol || 'http';
  const host = req.get('host');
  return `${proto}://${host}`;
}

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

  app.post('/api/integrations/stripe/connect', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    const userId = req.user?.claims?.sub || req.user?.id;
    const userName = `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email;
    const now = new Date();

    try {
      const stripeCfg = assertStripeServerConfig();
      if (!stripeCfg.ok) {
        console.error('[Stripe Connect] STRIPE_NOT_CONFIGURED', { organizationId });
        return res.status(400).json({
          success: false,
          code: 'STRIPE_NOT_CONFIGURED',
          message: 'Stripe is not configured. Set a valid STRIPE_SECRET_KEY in server env and restart the server.',
        });
      }

      const stripe = getStripeClient();

      const [existing] = await db
        .select()
        .from(integrationConnections)
        .where(and(eq(integrationConnections.organizationId, organizationId), eq(integrationConnections.provider, 'stripe')))
        .limit(1);

      const mode = stripeCfg.mode;
      if (mode === 'unknown') {
        return res.status(409).json({ success: false, code: 'STRIPE_MODE_UNKNOWN', message: 'Stripe server mode is unknown. Use a valid test or live Stripe server API key.' });
      }
      let stripeAccountId = existing?.externalAccountId ? String(existing.externalAccountId) : null;

      if (stripeAccountId && String(existing?.mode || "").toLowerCase() !== mode) {
        return res.status(409).json({
          success: false,
          code: 'STRIPE_MODE_MISMATCH',
          message: `Stored Stripe connection is ${existing?.mode || 'unknown'}; server is ${mode}. Disconnect the obsolete connection before reconnecting.`,
        });
      }

      if (!stripeAccountId) {
        const account = await stripe.accounts.create({
          type: 'express',
          capabilities: {
            card_payments: { requested: true },
            transfers: { requested: true },
          },
          metadata: {
            organizationId,
          },
        });

        stripeAccountId = String(account.id);

        await db
          .insert(integrationConnections)
          .values({
            organizationId,
            provider: 'stripe',
            externalAccountId: stripeAccountId,
            status: 'connected',
            mode,
            lastError: null,
            connectedAt: now,
            createdAt: now,
            updatedAt: now,
          } as any)
          .onConflictDoUpdate({
            target: [integrationConnections.organizationId, integrationConnections.provider],
            set: {
              externalAccountId: stripeAccountId,
              status: 'connected',
              mode,
              lastError: null,
              connectedAt: now,
              disconnectedAt: null,
              updatedAt: now,
            } as any,
          });
      }

      const origin = getBaseOrigin(req);
      const returnUrl = `${origin}/settings/integrations?stripe_connected=true`;
      const refreshUrl = `${origin}/settings/integrations?stripe_refresh=true`;

      const link = await stripe.accountLinks.create({
        account: stripeAccountId,
        type: 'account_onboarding',
        return_url: returnUrl,
        refresh_url: refreshUrl,
      });

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: userId || null,
          userName,
          actionType: 'stripe.connect.started',
          entityType: 'organization',
          entityId: organizationId,
          entityName: String(organizationId),
          description: 'Stripe Connect onboarding started',
          newValues: { stripeAccountId, mode } as any,
          createdAt: now,
        } as any);
      } catch (logErr: any) {
        console.error('[Stripe Connect] audit log failed:', { organizationId, message: String(logErr?.message || logErr) });
      }

      return res.json({ success: true, data: { onboardingUrl: link.url, stripeAccountId, mode } });
    } catch (error: any) {
      const message = String(error?.message || error);
      console.error('[Stripe Connect] Error:', { organizationId, message });

      try {
        await db
          .insert(integrationConnections)
          .values({
            organizationId,
            provider: 'stripe',
            status: 'error',
            mode: assertStripeServerConfig().mode === 'live' ? 'live' : 'test',
            lastError: message.slice(0, 800),
            updatedAt: now,
            createdAt: now,
          } as any)
          .onConflictDoUpdate({
            target: [integrationConnections.organizationId, integrationConnections.provider],
            set: { status: 'error', lastError: message.slice(0, 800), updatedAt: now } as any,
          });
      } catch {}

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: userId || null,
          userName,
          actionType: 'stripe.connect.failed',
          entityType: 'organization',
          entityId: organizationId,
          entityName: String(organizationId),
          description: 'Stripe Connect onboarding failed',
          newValues: { error: message.slice(0, 800) } as any,
          createdAt: now,
        } as any);
      } catch {}

      return res.status(500).json({ success: false, error: 'Failed to start Stripe Connect onboarding' });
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
