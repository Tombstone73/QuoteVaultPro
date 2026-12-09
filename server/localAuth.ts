import passport from "passport";
import session from "express-session";
import type { Express, RequestHandler } from "express";
import connectPg from "connect-pg-simple";
import { startDailySessionPruning } from "./services/sessionPruning";
import { Strategy as LocalStrategy } from "passport-local";
import bcrypt from "bcryptjs";
import { storage } from "./storage";
import { emailService } from "./emailService";
import { getUserOrganizations } from "./tenantContext";
import { db } from "./db";
import { pgTable, varchar, text, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql, eq, and, gt, isNull } from "drizzle-orm";
import crypto from "crypto";
import { auditLogs, authIdentities, customerPortalAccess, users } from "@shared/schema";
import { getPublicWebOrigin, getSessionCookieConfig, getSessionCookieName } from "./lib/appRuntimeConfig";
import {
  getPortalAccessForLogin,
  isPortalCustomerIdentity,
  recordPortalLogin,
  startDefaultPortalPasswordSetup,
} from "./services/customerPortalAccessService";

// Helper: Check if user must change password (invited state)
async function getMustChangePassword(userId: string): Promise<boolean> {
  const [identity] = await db
    .select()
    .from(authIdentities)
    .where(
      and(
        eq(authIdentities.userId, userId),
        eq(authIdentities.provider, 'password')
      )
    )
    .limit(1);

  // User must change password if they have a password hash but passwordSetAt is NULL
  return !!(identity && identity.passwordHash && !identity.passwordSetAt);
}

// Temporary inline schema definition until shared/schema.ts build issues are resolved
const passwordResetTokens = pgTable("password_reset_tokens", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull(),
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("password_reset_tokens_token_hash_unique").on(table.tokenHash),
  index("password_reset_tokens_user_id_idx").on(table.userId),
  index("password_reset_tokens_expires_at_idx").on(table.expiresAt),
]);

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

export function getSession() {
  const sessionTtl = 7 * 24 * 60 * 60 * 1000; // 7 days
  const pgStore = connectPg(session);
  const sessionStore = new pgStore({
    conString: process.env.DATABASE_URL,
    createTableIfMissing: false,
    ttl: sessionTtl,
    tableName: "sessions",
    pruneSessionInterval: false,
    disableTouch: true,  // prevent UPDATE on every session read; sessions expire by original TTL
  });
  
  startDailySessionPruning(sessionStore);

  const cookieConfig = getSessionCookieConfig(sessionTtl);
  
  // Diagnostic logging (non-sensitive)
  console.log('[Session] Cookie policy:', {
    env: nodeEnv,
    secure: cookieConfig.secure,
    sameSite: cookieConfig.sameSite,
    domain: cookieConfig.domain ?? '(host-only)',
    httpOnly: cookieConfig.httpOnly,
    maxAgeDays: sessionTtl / 1000 / 60 / 60 / 24,
    trustProxy: true,
  });
  
  return session({
    name: getSessionCookieName(),
    secret: process.env.SESSION_SECRET!,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    proxy: isProduction,
    cookie: cookieConfig,
  });
}

export async function setupAuth(app: Express) {
  app.set("trust proxy", 1);
  app.use(getSession());
  app.use(passport.initialize());
  app.use(passport.session());

  // Enforce password change for invited users (before other routes)
  app.use(async (req, res, next) => {
    // Skip enforcement if not authenticated
    if (!req.isAuthenticated()) {
      return next();
    }

    // Skip enforcement for allowlisted auth routes
    const allowlistedPaths = [
      '/api/auth/session',
      '/api/auth/logout',
      '/api/auth/complete-invite-password',
      '/api/auth/reset-password',
      '/api/auth/forgot-password',
      '/api/invites/preview',
      '/api/invites/accept',
      '/api/customer-portal/invites/preview',
      '/api/customer-portal/invites/accept',
    ];

    if (allowlistedPaths.includes(req.path)) {
      return next();
    }

    // Check if user must change password
    const user = req.user as any;
    const userId = user?.claims?.sub || user?.id;

    if (userId) {
      const mustChange = await getMustChangePassword(userId);
      
      // Block all other API routes if password change is required
      if (mustChange && req.path.startsWith('/api')) {
        return res.status(403).json({ 
          message: "Password change required", 
          code: "PASSWORD_CHANGE_REQUIRED" 
        });
      }
    }

    next();
  });

  // Production: Require valid user lookup
  // Development: Auto-create test users for convenience
  passport.use(
    new LocalStrategy(
      {
        usernameField: "email",
        passwordField: "password",
      },
      async (email, password, done) => {
        try {
          let user = await storage.getUserByEmail(email);
          
          if (!user) {
            if (isProduction) {
              // Production: No auto-creation, require existing user
              return done(null, false, { message: "Invalid credentials" });
            } else {
              // Development: Auto-create test user for convenience
              const userId = `local-${Date.now()}`;
              const isOwner = email === "dale@titan-graphics.com" || email.includes("owner");
              const isAdminUser = email.includes("admin") || isOwner;
              
              await storage.upsertUser({
                id: userId,
                email: email,
                firstName: "Test",
                lastName: "User",
                profileImageUrl: null,
                isAdmin: isAdminUser,
                role: isOwner ? "owner" : (isAdminUser ? "admin" : "employee"),
              });
              user = await storage.getUserByEmail(email);
            }
          }
          
          // Verify password if user exists and has password auth identity
          if (user) {
            const identity = await db
              .select()
              .from(authIdentities)
              .where(
                and(
                  eq(authIdentities.userId, user.id),
                  eq(authIdentities.provider, 'password')
                )
              )
              .limit(1);

            if (identity.length > 0 && identity[0].passwordHash) {
              // Verify password hash
              const isValid = await bcrypt.compare(password, identity[0].passwordHash);
              if (!isValid) {
                return done(null, false, { message: "Invalid credentials" });
              }
              
              // Log successful authentication (non-sensitive)
              if (nodeEnv !== 'production' || process.env.DEBUG_AUTH === 'true') {
                console.log(`[LocalAuth] User authenticated: ${email}`);
              }
            } else if (isProduction || user.mustSetPassword || isPortalCustomerIdentity(user)) {
              // Production and portal customers require a permanent password identity.
              return done(null, false, { message: "Invalid credentials" });
            }

            if (isPortalCustomerIdentity(user)) {
              const access = await getPortalAccessForLogin(user.id);
              if (!access || access.status !== 'ACTIVE') {
                return done(null, false, { message: "Invalid credentials" });
              }
            }
            // Development: Allow login even without password set for test users
          }
          
          return done(null, user);
        } catch (error: unknown) {
          // LOG: surface the real DB/query error so it's visible in server logs.
          // Without this the error becomes a generic 500 and the frontend
          // shows "Invalid credentials", masking root causes (e.g. missing column).
          const msg = (error as any)?.message ?? String(error);
          console.error('[LocalAuth] Strategy error during login:', {
            email: email ? email.substring(0, 3) + '***' : '(missing)',
            errorMessage: msg,
            hint: msg.includes('column') ? 'Possible DB schema mismatch — check pending migrations' : undefined,
          });
          return done(error);
        }
      }
    )
  );

  passport.serializeUser((user: any, cb) => cb(null, user.id));
  passport.deserializeUser(async (id: string, cb) => {
    try {
      const user = await storage.getUser(id);
      cb(null, user);
    } catch (error: unknown) {
      // LOG: surface real deserialize errors — missing column = schema not migrated.
      const msg = (error as any)?.message ?? String(error);
      console.error('[LocalAuth] deserializeUser error:', {
        userId: id ? id.substring(0, 8) + '...' : '(missing)',
        errorMessage: msg,
        hint: msg.includes('column') ? 'Possible DB schema mismatch — check pending migrations' : undefined,
      });
      cb(error);
    }
  });

  // Auth config endpoint - tells frontend which auth provider is active
  app.get("/api/auth/config", (req, res) => {
    res.json({ provider: "standard" });
  });

  // Session check endpoint - returns current user or 401
  app.get("/api/auth/session", async (req, res) => {
    if (!req.isAuthenticated()) {
      return res.status(401).json({ authenticated: false });
    }
    
    const user = req.user as any;
    const userId = user?.claims?.sub || user?.id;
    
    if (!userId) {
      return res.status(401).json({ authenticated: false });
    }
    
    const mustChangePassword = await getMustChangePassword(userId);
    
    res.json({ authenticated: true, user: req.user, mustChangePassword });
  });

  // Login endpoint for production
  app.post("/api/auth/login", passport.authenticate("local"), async (req, res) => {
    // Diagnostic logging for session/cookie setup (non-sensitive)
    if (nodeEnv !== 'production' || process.env.DEBUG_AUTH === 'true') {
      console.log(`[Login] Session created for user ${(req.user as any)?.email || (req.user as any)?.id}`);
      console.log('[Login] Session ID:', req.sessionID?.substring(0, 8) + '...');
      console.log('[Login] Sending Set-Cookie header');
    }

    // Stamp lastLoginAt for step-up auth (platform admin recent-login check)
    const loginUserId = (req.user as any)?.claims?.sub || (req.user as any)?.id;
    if (loginUserId) {
      await db
        .update(users)
        .set({ lastLoginAt: new Date() })
        .where(eq(users.id, loginUserId))
        .catch((err: unknown) => console.error('[Login] Failed to update lastLoginAt:', err));

      if (isPortalCustomerIdentity(req.user)) {
        await recordPortalLogin({ userId: loginUserId, req }).catch((err: unknown) =>
          console.error('[Login] Failed to record portal login:', err),
        );
      }
    }

    res.json({ success: true, user: req.user });
  });

  // Logout endpoint - destroy session and clear cookie
  app.post("/api/auth/logout", (req, res) => {
    req.logout((err) => {
      if (err) {
        return res.status(500).json({ success: false, message: "Logout failed" });
      }
      req.session.destroy((destroyErr) => {
        if (destroyErr) {
          console.error("Session destroy error:", destroyErr);
          return res.status(503).json({ success: false, message: "Logout failed" });
        }
        // Clear the session cookie
        const sessionCookieConfig = getSessionCookieConfig(7 * 24 * 60 * 60 * 1000);
        res.clearCookie(getSessionCookieName(), {
          path: "/",
          httpOnly: true,
          secure: sessionCookieConfig.secure === true,
          sameSite: sessionCookieConfig.sameSite,
          ...(sessionCookieConfig.domain ? { domain: sessionCookieConfig.domain } : {}),
        });
        res.json({ success: true });
      });
    });
  });

  // Password reset: Request reset link
  // Password reset: Request reset link
  // SMOKE TEST: POST /api/auth/forgot-password should return 200 in < 500ms
  // even when email delivery fails (e.g., invalid SMTP host in env).
  // Test: curl -X POST http://localhost:5000/api/auth/forgot-password \
  //       -H "Content-Type: application/json" \
  //       -d '{"email":"test@example.com"}' --max-time 1
  // Expected: 200 response with generic success message, email send logged as failure in background
  app.post("/api/auth/forgot-password", async (req, res) => {
    try {
      const { email } = req.body;
      console.log(`[Forgot Password] request received email=${email ? email.substring(0, 3) + '***' : '(missing)'}`);

      if (!email || typeof email !== 'string') {
        console.log(`[Forgot Password] response returned status=400 reason=email_missing`);
        return res.status(400).json({
          success: false,
          message: "Email is required"
        });
      }

      // Always return success to avoid email enumeration
      const genericMessage = "If an account exists for that email, a reset link has been sent.";

      // Respond immediately - don't wait for email send
      console.log(`[Forgot Password] response returned status=200 (generic)`);
      res.json({
        success: true,
        message: genericMessage
      });

      // Background work: send email asynchronously (fire-and-forget)
      // Use setImmediate to ensure response is sent before starting async work
      setImmediate(async () => {
        try {
          console.log(`[Password Reset] Processing request for email: ${email.substring(0, 3)}***`);
          
          // Look up user by email
          const user = await storage.getUserByEmail(email.trim().toLowerCase());

          if (!user) {
            // Default-on customer access: a legitimate, uniquely-resolved
            // contact can receive the existing one-time setup flow. The HTTP
            // response remains identical for unknown/ambiguous addresses.
            await startDefaultPortalPasswordSetup({ email, req });
            console.log('[Password Reset] No user found for email (generic response retained)');
            return;
          }

          // Generate secure random token (32 bytes = 64 hex chars)
          const resetToken = crypto.randomBytes(32).toString('hex');
          
          // Hash the token before storing (never store plain token)
          const tokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');

          // Token expires in 1 hour
          const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

          // Store hashed token in database
          await db.insert(passwordResetTokens).values({
            userId: user.id,
            tokenHash,
            expiresAt,
          });

          console.log(`[Password Reset] Token generated and stored for user ${user.id}`);

          // Build reset link
          const resetBaseUrl = getPublicWebOrigin() || "https://www.printershero.com";
          const resetUrl = `${resetBaseUrl}/reset-password?token=${resetToken}`;

          // Get user's organization for email settings
          const userMemberships = await getUserOrganizations(user.id);
          const portalAccess = isPortalCustomerIdentity(user) ? await getPortalAccessForLogin(user.id) : null;
          const defaultOrgId = userMemberships.find(m => m.isDefault)?.organizationId || 
                               userMemberships[0]?.organizationId ||
                               portalAccess?.organizationId;

          if (!defaultOrgId) {
            // Token was created above but cannot be delivered — user has no org membership
            // so there is no Gmail OAuth connection to send through.
            console.error(`[Password Reset] No organization found for user ${user.id} — reset token created but email undeliverable`);
            return;
          }

          console.log(`[Password Reset] Attempting to send email via org ${defaultOrgId}`);
          // Log domain+path only — never log token in URL
          try {
            const u = new URL(resetUrl);
            console.log(`[Password Reset] Reset link domain: ${u.origin}/reset-password (token omitted)`);
          } catch {
            console.log(`[Password Reset] Reset link generated (domain could not be parsed)`);
          }
          
          try {
            const emailResult = await emailService.sendEmail(defaultOrgId, {
              to: email,
              subject: "Password Reset Request - QuoteVaultPro",
              html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                  <h2>Password Reset Request</h2>
                  <p>You requested to reset your password for your QuoteVaultPro account.</p>
                  <p>Click the link below to reset your password:</p>
                  <p>
                    <a href="${resetUrl}" style="background-color: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
                      Reset Password
                    </a>
                  </p>
                  <p>Or copy and paste this link into your browser:</p>
                  <p style="word-break: break-all; color: #666;">${resetUrl}</p>
                  <p><strong>This link will expire in 1 hour.</strong></p>
                  <p>If you didn't request a password reset, you can safely ignore this email.</p>
                  <hr style="border: none; border-top: 1px solid #ddd; margin: 30px 0;" />
                  <p style="color: #666; font-size: 12px;">
                    This is an automated message from QuoteVaultPro. Please do not reply to this email.
                  </p>
                </div>
              `
            });

            console.log(`[Password Reset] ✅ Email sent successfully - messageId: ${emailResult}`);
          } catch (error: any) {
            // Log detailed error for debugging
            console.error('[Password Reset] ❌ Email send FAILED:', {
              errorCode: error?.code || 'UNKNOWN',
              errorMessage: error?.message || String(error),
              errorCommand: error?.command,
              errorStack: error?.stack,
            });
            // Note: Error is logged but response was already sent to client
          }
        } catch (error: any) {
          // Log error with code for debugging (ETIMEDOUT, etc.)
          const errorCode = error?.code || 'UNKNOWN';
          const errorMessage = error?.message || String(error);
          console.error(`[Password Reset] Background processing failed [${errorCode}]: ${errorMessage}`);
          if (error?.stack) {
            console.error('[Password Reset] Stack trace:', error.stack);
          }
        }
      });

    } catch (error) {
      console.error("[Password Reset] Error:", error);
      // Generic error - don't expose details
      res.status(500).json({ 
        success: false, 
        message: "An error occurred. Please try again later." 
      });
    }
  });

  // Password reset: Complete reset with token
  app.post("/api/auth/reset-password", async (req, res) => {
    try {
      const { token, newPassword } = req.body;

      if (!token || typeof token !== 'string') {
        return res.status(400).json({ 
          success: false, 
          message: "Reset token is required" 
        });
      }

      if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
        return res.status(400).json({ 
          success: false, 
          message: "Password must be at least 8 characters long" 
        });
      }

      // Hash the provided token to match against stored hash
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

      // Find valid token (not used, not expired)
      const [resetRecord] = await db
        .select()
        .from(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.tokenHash, tokenHash),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, new Date())
          )
        )
        .limit(1);

      if (!resetRecord) {
        return res.status(400).json({ 
          success: false, 
          message: "Invalid or expired reset token" 
        });
      }

      // Hash the new password with bcrypt
      const passwordHash = await bcrypt.hash(newPassword, 10);

      // Consume and install atomically: an administrative invalidation or a
      // competing redemption after the initial lookup must win before any write.
      const changed = await db.transaction(async tx => {
      const [consumed] = await tx.update(passwordResetTokens).set({ usedAt: new Date() }).where(and(
        eq(passwordResetTokens.id, resetRecord.id), isNull(passwordResetTokens.usedAt), gt(passwordResetTokens.expiresAt, new Date())
      )).returning({ id: passwordResetTokens.id });
      if (!consumed) return false;

      // Update auth identity with new password hash
      await tx
        .insert(authIdentities)
        .values({
          userId: resetRecord.userId,
          provider: 'password',
          passwordHash: passwordHash,
          passwordSetAt: new Date(), // Mark password as permanently set
        })
        .onConflictDoUpdate({
          target: [authIdentities.userId, authIdentities.provider],
          set: {
            passwordHash: passwordHash,
            passwordSetAt: new Date(),
            updatedAt: sql`now()`,
          },
        });

      const [resetUser] = await tx
        .select({ id: users.id, accountType: users.accountType, role: users.role })
        .from(users)
        .where(eq(users.id, resetRecord.userId))
        .limit(1);

      if (isPortalCustomerIdentity(resetUser)) {
        const [access] = await tx
          .update(customerPortalAccess)
          .set({ passwordSetAt: new Date(), updatedAt: new Date() })
          .where(eq(customerPortalAccess.userId, resetRecord.userId))
          .returning();

        if (access) {
          await tx.insert(auditLogs).values({
            organizationId: access.organizationId,
            userId: resetRecord.userId,
            actionType: "PORTAL_PASSWORD_SET",
            entityType: "customer_portal_access",
            entityId: access.id,
            description: `Portal password set for ${access.email}`,
            newValues: {
              customerId: access.customerId,
              contactId: access.contactId,
              targetUserId: resetRecord.userId,
              source: "password_reset",
            },
            ipAddress: req.ip,
            userAgent: req.get("user-agent"),
          });
        }
      }

      await tx.update(users).set({ mustSetPassword:false }).where(eq(users.id, resetRecord.userId));
      return true;
      });
      if (!changed) return res.status(400).json({ success:false, message:'Invalid or expired reset token' });

      res.json({ 
        success: true, 
        message: "Password updated successfully" 
      });

    } catch (error) {
      console.error("[Password Reset] Reset error:", error);
      res.status(500).json({ 
        success: false, 
        message: "Failed to reset password. Please try again." 
      });
    }
  });

  // Complete invite: Set permanent password after logging in with temp password
  app.post("/api/auth/complete-invite-password", async (req, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ 
          success: false, 
          message: "You must be logged in to change your password" 
        });
      }

      const user = req.user as any;
      const userId = user?.claims?.sub || user?.id;

      if (!userId) {
        return res.status(401).json({ 
          success: false, 
          message: "Invalid session" 
        });
      }

      const { newPassword } = req.body;

      if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
        return res.status(400).json({ 
          success: false, 
          message: "Password must be at least 8 characters long" 
        });
      }

      // Verify user is in invited state (must change password)
      const mustChange = await getMustChangePassword(userId);
      if (!mustChange) {
        return res.status(400).json({ 
          success: false, 
          message: "Your password does not need to be changed" 
        });
      }

      // Hash the new password with bcrypt
      const passwordHash = await bcrypt.hash(newPassword, 10);

      // Update auth identity with new password hash and set passwordSetAt
      await db
        .update(authIdentities)
        .set({
          passwordHash: passwordHash,
          passwordSetAt: new Date(), // Mark password as permanently set
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(authIdentities.userId, userId),
            eq(authIdentities.provider, 'password')
          )
        );

      res.json({ 
        success: true, 
        message: "Password updated successfully" 
      });

    } catch (error) {
      console.error("[Complete Invite] Password change error:", error);
      res.status(500).json({ 
        success: false, 
        message: "Failed to update password. Please try again." 
      });
    }
  });

  // Development-only: Auto-login endpoint for convenience
  if (!isProduction) {
    app.get("/api/auto-login", async (req, res) => {
      try {
        const email = (req.query.email as string) || "test@local.dev";
        let user = await storage.getUserByEmail(email);

        if (!user) {
          const userId = `local-test-user`;
          await storage.upsertUser({
            id: userId,
            email: "test@local.dev",
            firstName: "Test",
            lastName: "User",
            profileImageUrl: null,
            isAdmin: true,
            role: "owner",
          });
          user = await storage.getUserByEmail("test@local.dev");
        }

        if (!user) {
          return res.status(404).json({ message: "User not found" });
        }

        req.login(user, (err) => {
          if (err) {
            return res.status(500).json({ message: "Login failed" });
          }
          res.redirect("/");
        });
      } catch (error) {
        console.error("Auto-login error:", error);
        res.status(500).json({ message: "Auto-login failed" });
      }
    });

    // Dev convenience: GET /api/login redirects to auto-login
    app.get("/api/login", async (req, res) => {
      res.redirect("/api/auto-login");
    });
  }
}

export const isAuthenticated: RequestHandler = async (req, res, next) => {
  if (!req.isAuthenticated()) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  next();
};

export const isAdmin: RequestHandler = async (req, res, next) => {
  const user = req.user as any;
  if (!user?.id) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  const dbUser = await storage.getUser(user.id);
  if (!dbUser?.isAdmin) {
    return res.status(403).json({ message: "Forbidden - Admin access required" });
  }

  next();
};
