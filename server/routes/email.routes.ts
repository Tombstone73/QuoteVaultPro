/**
 * email.routes.ts
 *
 * Email sending and platform-managed Gmail OAuth connection routes.
 *
 * Send routes:
 *   POST   /api/email/test              — send test email via connected Gmail account
 *   POST   /api/quotes/:id/email        — send quote email to recipient
 *   POST   /api/orders/:id/email        — send order email to recipient
 *
 * Platform OAuth routes:
 *   GET    /api/email/google/start      — generate OAuth URL, redirect user to Google
 *   GET    /api/email/google/callback   — receive code, exchange tokens, store connection
 *   GET    /api/email/connection        — current connection status for the org
 *   POST   /api/email/disconnect        — revoke org Gmail connection
 *   PATCH  /api/email/from-name         — update display name without re-doing OAuth
 *
 * Placement: server/routes/email.routes.ts
 * Registered by: server/routes.ts via registerEmailRoutes
 */

import crypto from "crypto";
import { outboundGmailSetup, type GmailSetup } from '../operations/gmailSetup';
import { startGmailBrowserState, consumeGmailBrowserState } from '../services/gmailBrowserState';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { deliverQueuedQuoteEmail, quoteSend, stageQuoteEmail } from '../services/quotes/quoteEmailQueue';
import type { Express } from "express";
import { google } from "googleapis";
import { connectionStatus, disconnectEmail, updateFromName } from '../operations/organizationEmail';
import { orderEmail, testEmail } from '../services/organizationEmailQueue';
import { db } from "../db";
import { storage } from "../storage";
import { getRequestOrganizationId } from "../tenantContext";
import { normalizeRole } from "@shared/roleAccess";
import {
  QuoteEmailRecipientError,
} from "../lib/quoteEmailRecipientFallback";

function getGmailRedirectUri(req: any): string {
  if (process.env.GOOGLE_OAUTH_REDIRECT_URI) return process.env.GOOGLE_OAUTH_REDIRECT_URI;
  const base = (process.env.APP_URL ?? `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  return `${base}/api/email/google/callback`;
}

function getSettingsRedirectUrl(req: any, query?: string): string {
  const base = (process.env.APP_URL ?? `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  return `${base}/settings/email${query ? `?${query}` : ''}`;
}

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

export function registerEmailRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdmin: any;
  },
): void {
  const { isAuthenticated, tenantContext, isAdmin } = middleware;
  const staffOps = staffOperationsFor(app);
  staffOps.register(quoteSend);
  staffOps.register(connectionStatus);
  staffOps.register(outboundGmailSetup);
  staffOps.register(disconnectEmail);
  staffOps.register(updateFromName);
  staffOps.register(testEmail);
  staffOps.register(orderEmail);

  const reviewedSend = (op:typeof orderEmail | typeof testEmail) => async (req:any,res:any) => {
    try {
      const actor=staffActorFromRequest(req), requestKey=req.get('Idempotency-Key');
      const input=op===orderEmail ? {orderId:req.params.id,requestKey,message:req.body} : {...req.body,requestKey};
      if(req.get('Email-Review')==='preview') {
        const review=await staffOps.preview(op.id,actor,input);
        return res.json({revision:review.revision,...review.preview});
      }
      const value=await db.transaction(async tx=>{
        const current=await staffOps.preview(op.id,actor,input,tx);
        if(req.get('Email-Review')!==current.revision) throw new StaffOperationError(409,'Review the current email before sending.');
        return staffOps.execute(op.id,actor,input,tx);
      },{isolationLevel:'serializable'});
      const { wakeBulkInvoiceEmailQueueWorker } = await import('../services/invoiceBulkEmailQueue.service');
      wakeBulkInvoiceEmailQueueWorker();
      return res.status(202).json(value);
    } catch(error){return res.status(error instanceof StaffOperationError?error.status:500).json({success:false,message:error instanceof StaffOperationError?error.message:'Email request could not be processed.'});}
  };

  // ==================== Email Sending Routes ====================

  app.post("/api/email/test", isAuthenticated, tenantContext, isAdmin, reviewedSend(testEmail));

  app.post("/api/quotes/:id/email", isAuthenticated, tenantContext, async (req: any, res) => {
    const { id } = req.params;
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      const userRole = normalizeRole(req.actorOrgRole ?? req.orgRole);
      const isInternalUser = ['owner', 'admin', 'manager', 'employee'].includes(userRole);

      if (!userId) return res.sendStatus(401);
      const input = { quoteId:id, requestKey:req.get('Idempotency-Key') || crypto.randomUUID(), message:req.body };
      const actor = isInternalUser ? staffActorFromRequest(req) : { organizationId, userId, organizationRole:null, permissions:[], email:req.user?.email, ipAddress:req.ip, userAgent:req.get('user-agent') };
      const {jobId} = await db.transaction(tx=>isInternalUser ? staffOps.execute(quoteSend.id,actor,input,tx) as Promise<{jobId:string}> : stageQuoteEmail(actor,input,tx));
      const value=await deliverQueuedQuoteEmail(jobId);
      return res.status(value!.status).json(value!.result);
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,message:error.message});
      if (error instanceof QuoteEmailRecipientError) {
        return res.status(error.statusCode).json(error.result ?? {
          success: false,
          message: error.message,
        });
      }
      if ((error as { code?: string })?.code === "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD") {
        return res.status(409).json({ success: false, message: "This send request was already used with a different draft." });
      }
      console.error(`[QUOTE_EMAIL] Error in email endpoint for quote ${id}:`, error);
      res.status(500).json({
        success: false,
        message: error instanceof Error ? error.message : "Failed to process email request"
      });
    }
  });

  app.post("/api/orders/:id/email", isAuthenticated, tenantContext, reviewedSend(orderEmail));

  // ==================== Platform Gmail OAuth Routes (migration 0061) ====================

  /**
   * GET /api/email/google/start
   * Read the authorized setup handoff. The explicit browser Connect action
   * additionally creates a one-time state and receives the Google consent URL.
   */
  app.get("/api/email/google/start", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    try {
      const actor=staffActorFromRequest(req);
      const setup=await staffOps.read(outboundGmailSetup.id,actor,req.query) as GmailSetup;
      if(req.get('X-PH-Gmail-Consent')!=='start') return res.json({success:true,data:setup});
      const clientId = process.env.GOOGLE_CLIENT_ID;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
      if (!clientId || !clientSecret) {
        return res.status(503).json({
          message: "Gmail OAuth is not configured on this platform. Contact your administrator to set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.",
        });
      }

      const redirectUri = getGmailRedirectUri(req);
      const state = await startGmailBrowserState(req.sessionID,actor,setup);

      const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
      const authUrl = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent', // always return a refresh token
        scope: [
          'https://www.googleapis.com/auth/gmail.send',
          'https://www.googleapis.com/auth/userinfo.email',
          'https://www.googleapis.com/auth/userinfo.profile',
        ],
        state,
      });

      res.json({ url: authUrl });
    } catch (error) {
      res.status(error instanceof StaffOperationError?error.status:500).json({ message:'Failed to start Gmail OAuth flow' });
    }
  });

  /**
   * GET /api/email/google/callback
   * Receives the authorization code from Google, exchanges it for tokens,
   * retrieves the connected Gmail address, and stores the connection.
   *
   * No isAuthenticated middleware — the request comes from a Google redirect.
   * The single-use state binds the authenticated browser session and current organization administrator.
   *
   * On success: redirects to /settings/email?connected=true
   * On failure: redirects to /settings/email?error=<reason>
   */
  app.get("/api/email/google/callback", async (req: any, res) => {
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    const { code, state, error: oauthError } = req.query as Record<string, string>;
    const parsed = await consumeGmailBrowserState('outbound',req,state).catch(()=>null);
    if (!parsed) {
      console.warn('[Gmail OAuth] /callback — invalid or expired state token');
      return res.redirect(getSettingsRedirectUrl(req, 'error=invalid_state'));
    }
    const { organizationId } = parsed;
    if(oauthError) return res.redirect(getSettingsRedirectUrl(req,oauthError==='access_denied'?'error=cancelled':'error=authorization_failed'));

    if (!code || typeof code!=='string' || code.length>8192) {
      return res.redirect(getSettingsRedirectUrl(req, 'error=missing_code'));
    }

    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return res.redirect(getSettingsRedirectUrl(req, 'error=platform_not_configured'));
    }

    const redirectUri = getGmailRedirectUri(req);
    const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

    // --- Exchange code for tokens ---
    let refreshToken: string;
    try {
      const { tokens } = await oauth2Client.getToken(code);
      if (!tokens.refresh_token) {
        // This happens if the user already authorized and Google didn't re-issue the refresh token.
        // prompt=consent in /start should prevent this, but catch it defensively.
        console.error('[Gmail OAuth] /callback — no refresh_token in token response');
        return res.redirect(getSettingsRedirectUrl(req, 'error=no_refresh_token'));
      }
      refreshToken = tokens.refresh_token;
      oauth2Client.setCredentials(tokens);
    } catch (err) {
      console.error('[Gmail OAuth] /callback token exchange failed');
      // Mark the connection as failed if a prior record exists
      try { await storage.markEmailConnectionStatus(organizationId, 'token_exchange_failed'); } catch (_) {}
      return res.redirect(getSettingsRedirectUrl(req, 'error=token_exchange_failed'));
    }

    // --- Retrieve connected Gmail address (TEMP → PERMANENT boundary) ---
    // We only write the permanent connection record AFTER we have a valid email address.
    let connectedEmail: string;
    try {
      const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
      const { data } = await oauth2.userinfo.get();
      if (!data.email) throw new Error('Google did not return an email address');
      connectedEmail = data.email;
    } catch (err) {
      console.error('[Gmail OAuth] /callback profile lookup failed');
      try { await storage.markEmailConnectionStatus(organizationId, 'token_exchange_failed'); } catch (_) {}
      return res.redirect(getSettingsRedirectUrl(req, 'error=profile_lookup_failed'));
    }

    // --- Persist the permanent connection record ---
    try {
      await storage.upsertGmailConnection(organizationId, {
        connectedEmail,
        refreshToken,
      });
      console.log(`[Gmail OAuth] /callback — connection stored for org ${organizationId}, email ${connectedEmail}`);
    } catch (err) {
      console.error('[Gmail OAuth] /callback connection storage failed');
      return res.redirect(getSettingsRedirectUrl(req, 'error=storage_failed'));
    }

    return res.redirect(getSettingsRedirectUrl(req, 'connected=true'));
  });

  /**
   * GET /api/email/connection
   * Returns the current Gmail connection state for the org.
   * Never exposes tokens or client secrets.
   * Must never return 500 — the UI depends on this for initial page render.
   */
  app.get("/api/email/connection", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    const platformConfigured = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

    try {
      return res.json(await staffOps.read(connectionStatus.id, staffActorFromRequest(req), {}));
    } catch (error) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      // Log for Railway diagnostics but never crash the UI with a 500.
      console.error('[Gmail OAuth] /connection — unexpected error:', error);
      return res.json({
        status: 'not_connected',
        connected: false,
        connectedEmail: null,
        fromName: null,
        settingsId: null,
        connectedAt: null,
        platformConfigured,
      });
    }
  });

  /**
   * POST /api/email/disconnect
   * Clears the refresh token and marks the connection disconnected.
   * Does not delete the record so fromName is preserved for reconnection.
   */
  app.post("/api/email/disconnect", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      res.json(await db.transaction(tx=>staffOps.execute(disconnectEmail.id,staffActorFromRequest(req),req.body ?? {},tx)));
    } catch (error) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      console.error('[Gmail OAuth] /disconnect error:', error);
      res.status(500).json({ message: 'Failed to disconnect Gmail account' });
    }
  });

  /**
   * PATCH /api/email/from-name
   * Updates the display name on the connected account without re-doing OAuth.
   */
  app.patch("/api/email/from-name", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      res.json(await db.transaction(tx=>staffOps.execute(updateFromName.id,staffActorFromRequest(req),req.body,tx)));
    } catch (error) {
      if(error instanceof StaffOperationError) return res.status(error.status).json({message:error.message});
      console.error('[Gmail OAuth] /from-name error:', error);
      res.status(500).json({ message: 'Failed to update display name' });
    }
  });
}
