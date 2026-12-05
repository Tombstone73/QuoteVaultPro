/**
 * users.routes.ts
 *
 * User Management and Admin User Invite System routes
 * extracted from server/routes.ts.
 *
 * Routes:
 *   GET    /api/users
 *   POST   /api/users/invite
 *   PATCH  /api/users/:id
 *   DELETE /api/users/:id
 *
 *   GET    /api/admin/users
 *   POST   /api/admin/users
 *   POST   /api/admin/users/:id/reset-password
 *
 * Placement: server/routes/users.routes.ts
 * Registered by: server/routes.ts via registerUsersRoutes
 */

import { changeMemberRole, removeMembership, directory, adminDirectory } from '../operations/memberships';
import { staffActorFromRequest, StaffOperationError, staffOperationsFor } from '../operations';
import type { Express } from "express";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { eq, and, sql } from "drizzle-orm";
import crypto from "crypto";
import { db } from "../db";
import { users, userOrganizations, authIdentities } from "@shared/schema";
import { getRequestOrganizationId } from "../tenantContext";
import { emailService } from "../emailService";
// NOTE: user_organizations.role is the authoritative org-scoped role.
// users.role / users.is_admin are global identity fields and must NOT be used
// for org invite / role-assignment permission checks.
import { canAssignOrgRole } from "../lib/orgPermissions";
import { getPublicWebOrigin } from "../lib/appRuntimeConfig";

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

export function registerUsersRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    requireOrgOwnerAdmin: any;
    requireOrgCanInvite: any;
    isAdminOrOwner: any;
  },
): void {
  const { isAuthenticated, tenantContext, requireOrgOwnerAdmin, isAdminOrOwner } = middleware;

  const registry = staffOperationsFor(app);
  for (const operation of [directory, adminDirectory, changeMemberRole, removeMembership]) registry.register(operation);

  // User management routes - org-scoped
  // GET is scoped by tenantContext so existing workflow assignment screens can
  // list org staff without granting user-management mutation permissions.
  app.get("/api/users", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      res.json(await registry.read(directory.id, staffActorFromRequest(req), {}));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error fetching users:", error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  // Invite a new user to the organization.
  // Allowed for: owner, admin. member/manager cannot manage users from settings.
  // Role-assignment scope is enforced per actor role (canAssignOrgRole).
  app.post("/api/users/invite", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const { email: rawEmail, orgRole = 'member' } = req.body;

      if (!rawEmail || typeof rawEmail !== 'string') {
        return res.status(400).json({ message: "Email is required" });
      }

      const email = rawEmail.trim().toLowerCase();

      // Validate that the requested role is a known org role
      if (!['owner', 'admin', 'manager', 'member'].includes(orgRole)) {
        return res.status(400).json({ message: "Invalid org role. Must be owner, admin, manager, or member." });
      }

      // Enforce role-assignment scope: actor's org role determines which target
      // roles they may assign. req.actorOrgRole is set by requireOrgOwnerAdmin.
      // This check runs server-side regardless of what the frontend sends.
      if (!canAssignOrgRole(req.actorOrgRole, orgRole)) {
        return res.status(403).json({ message: `Your role (${req.actorOrgRole}) is not permitted to assign the '${orgRole}' role.` });
      }

      // Generate cryptographically strong temporary password
      const tempPassword = crypto.randomBytes(9).toString('base64url');

      // Hash the temporary password
      const bcryptModule = await import('bcryptjs');
      const passwordHash = await bcryptModule.hash(tempPassword, 10);

      const invitedUser = await db.transaction(async (tx) => {
        // Check if user already exists
        const [existingUser] = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, email))
          .limit(1);

        let userId: string;

        if (existingUser) {
          userId = existingUser.id;

          // Check if already in this org
          const [existingMembership] = await tx
            .select()
            .from(userOrganizations)
            .where(
              and(
                eq(userOrganizations.userId, userId),
                eq(userOrganizations.organizationId, organizationId)
              )
            )
            .limit(1);

          if (existingMembership) {
            throw Object.assign(new Error("User already exists in this organization"), { statusCode: 400 });
          }
        } else {
          // Create new user
          userId = `user-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
          await tx.insert(users).values({
            id: userId,
            email: email,
            firstName: null,
            lastName: null,
            role: 'employee',
            isAdmin: false,
            profileImageUrl: null,
            passwordHash: null,
          });
        }

        // Upsert auth identity with temp password (passwordSetAt = NULL indicates invited state)
        await tx
          .insert(authIdentities)
          .values({
            userId: userId,
            provider: 'password',
            passwordHash: passwordHash,
            passwordSetAt: null, // NULL = invited/temp password state
          })
          .onConflictDoUpdate({
            target: [authIdentities.userId, authIdentities.provider],
            set: {
              passwordHash: passwordHash,
              passwordSetAt: null,
              updatedAt: sql`now()`,
            },
          });

        // Add user to organization in the same transaction as user/auth creation.
        await tx.insert(userOrganizations).values({
          userId: userId,
          organizationId: organizationId,
          role: orgRole,
          isDefault: true,
        });

        return { id: userId, email, orgRole };
      });

      // Send invite email asynchronously (non-blocking)
      setImmediate(async () => {
        console.log(`[Invite] Email attempted: to=${email} orgId=${organizationId}`);
        try {
          const appUrl = getPublicWebOrigin() || 'https://www.printershero.com';
          console.log(`[Invite] Login link base: ${appUrl}`);

          const msgId = await emailService.sendEmail(organizationId, {
            to: email,
            subject: "You're invited to PrintersHero",
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>Welcome to PrintersHero!</h2>
                <p>You've been invited to join PrintersHero, a printing company management system.</p>

                <h3>Your Login Credentials</h3>
                <p><strong>Email:</strong> ${email}</p>
                <p><strong>Temporary Password:</strong> <code style="background: #f4f4f5; padding: 4px 8px; border-radius: 4px;">${tempPassword}</code></p>

                <p style="margin: 24px 0;">
                  <a href="${appUrl}/login" style="background-color: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
                    Log In to PrintersHero
                  </a>
                </p>

                <p><strong>Important:</strong> You will be required to change your password on first login.</p>

                <p style="color: #71717a; font-size: 14px; margin-top: 32px;">
                  If you did not expect this invitation, please ignore this email.
                </p>
              </div>
            `,
          });
          console.log(`[Invite] Email sent: to=${email} messageId=${msgId}`);
        } catch (emailError: any) {
          console.error(`[Invite] Email failed: to=${email} error=${emailError?.message}`);
        }
      });

      res.json({ success: true, data: { user: invitedUser } });
    } catch (error) {
      console.error("Error inviting user:", error);
      const statusCode = (error as any)?.statusCode;
      if (statusCode) {
        return res.status(statusCode).json({ message: (error as any).message });
      }
      res.status(500).json({ message: "Failed to invite user" });
    }
  });

  app.patch("/api/users/:id", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const actor = staffActorFromRequest(req);
      res.json(await db.transaction(tx => registry.execute(changeMemberRole.id, actor, { ...req.body, memberId: req.params.id }, tx)));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error updating user:", error);
      res.status(500).json({ message: "Failed to update user" });
    }
  });

  app.delete("/api/users/:id", isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req: any, res) => {
    try {
      const actor = staffActorFromRequest(req);
      res.json(await db.transaction(tx => registry.execute(removeMembership.id, actor, { memberId: req.params.id }, tx)));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error removing user:", error);
      res.status(500).json({ message: "Failed to remove user" });
    }
  });

  // ============================================================
  // ADMIN USER INVITE SYSTEM (Owner/Admin only, Org-scoped)
  // ============================================================

  // List all users in organization (owner/admin only)
  app.get("/api/admin/users", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      res.json({ success: true, data: await registry.read(adminDirectory.id, staffActorFromRequest(req), {}) });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error fetching admin users:", error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  // Create user with temporary password and send invite email (owner/admin only)
  app.post("/api/admin/users", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(403).json({ message: "No organization context" });
      }

      const schema = z.object({
        email: z.string().email(),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        role: z.enum(['owner', 'admin', 'manager', 'employee']).default('employee'),
      });

      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: fromZodError(parsed.error).toString() });
      }

      const { email, firstName, lastName, role } = parsed.data;

      // Check if user already exists in this organization
      const existingUser = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);

      if (existingUser.length > 0) {
        // Check if already in this org
        const existingMembership = await db
          .select()
          .from(userOrganizations)
          .where(
            and(
              eq(userOrganizations.userId, existingUser[0].id),
              eq(userOrganizations.organizationId, organizationId)
            )
          )
          .limit(1);

        if (existingMembership.length > 0) {
          return res.status(400).json({ message: "User already exists in this organization" });
        }
      }

      // Generate cryptographically strong temporary password (20 chars)
      const tempPassword = crypto.randomBytes(15).toString('base64').slice(0, 20);

      // Hash the temporary password using bcrypt
      const bcrypt = await import('bcryptjs');
      const passwordHash = await bcrypt.hash(tempPassword, 10);

      // Create user
      const userId = `user-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
      await db.insert(users).values({
        id: userId,
        email: email.toLowerCase().trim(),
        firstName: firstName || null,
        lastName: lastName || null,
        role: role,
        isAdmin: role === 'owner' || role === 'admin',
        mustSetPassword: true, // Force password change on first login
        profileImageUrl: null,
        passwordHash: null, // DEPRECATED field, leave null
      });

      // Create auth identity with temp password.
      // passwordSetAt: null signals invited/temp state — enforcement middleware
      // (getMustChangePassword) blocks all API routes until user sets a permanent password.
      await db.insert(authIdentities).values({
        userId: userId,
        provider: 'password',
        passwordHash: passwordHash,
        passwordSetAt: null,
      });
      console.log(`[Admin Invite] Auth identity created: userId=${userId} passwordSetAt=null (invited state)`);

      // Add user to organization
      await db.insert(userOrganizations).values({
        userId: userId,
        organizationId: organizationId,
        role: role === 'owner' || role === 'admin' ? 'admin' : 'member',
        isDefault: true,
      });

      // Send invite email asynchronously (non-blocking)
      setImmediate(async () => {
        console.log(`[Admin Invite] Email attempted: to=${email} orgId=${organizationId}`);
        try {
          const appUrl = getPublicWebOrigin() || 'https://www.printershero.com';
          console.log(`[Admin Invite] Login link base: ${appUrl}`);

          const msgId = await emailService.sendEmail(organizationId, {
            to: email,
            subject: "You're invited to PrintersHero",
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>Welcome to PrintersHero!</h2>
                <p>You've been invited to join PrintersHero, a printing company management system.</p>

                <h3>Your Login Credentials</h3>
                <p><strong>Email:</strong> ${email}</p>
                <p><strong>Temporary Password:</strong> <code>${tempPassword}</code></p>

                <p>
                  <a href="${appUrl}/login" style="background-color: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
                    Log In to PrintersHero
                  </a>
                </p>

                <p style="color: #ef4444; font-weight: bold;">
                  You will be prompted to set a new password after logging in.
                </p>

                <p style="color: #6b7280; font-size: 14px; margin-top: 24px;">
                  If you have any questions, please contact your system administrator.
                </p>
              </div>
            `,
          });

          console.log(`[Admin Invite] Email sent: to=${email} messageId=${msgId}`);
        } catch (emailError: any) {
          console.error(`[Admin Invite] Email failed: to=${email} error=${emailError?.message}`);
          // Don't throw - user is already created
        }
      });

      // Never return temp password in API response
      res.json({
        success: true,
        message: "User invited successfully. They will receive an email with login credentials.",
        data: {
          id: userId,
          email,
          firstName,
          lastName,
          role,
          mustSetPassword: true
        }
      });
    } catch (error) {
      console.error("Error creating user invite:", error);
      res.status(500).json({ message: "Failed to create user" });
    }
  });

  // Reset user password and resend invite (owner/admin only)
  app.post("/api/admin/users/:id/reset-password", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(403).json({ message: "No organization context" });
      }

      const { id } = req.params;

      // Verify user exists in this organization
      const [membership] = await db
        .select({ userId: userOrganizations.userId })
        .from(userOrganizations)
        .innerJoin(users, eq(userOrganizations.userId, users.id))
        .where(
          and(
            eq(users.id, id),
            eq(userOrganizations.organizationId, organizationId)
          )
        )
        .limit(1);

      if (!membership) {
        return res.status(404).json({ message: "User not found in this organization" });
      }

      const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      // Generate new temporary password
      const tempPassword = crypto.randomBytes(15).toString('base64').slice(0, 20);
      const bcrypt = await import('bcryptjs');
      const passwordHash = await bcrypt.hash(tempPassword, 10);

      // Reset auth identity to invited/temp state.
      // passwordSetAt: null signals temp state — enforcement middleware blocks all API
      // routes until the user sets a permanent password via /api/auth/complete-invite-password.
      await db
        .update(authIdentities)
        .set({
          passwordHash: passwordHash,
          passwordSetAt: null,
        })
        .where(
          and(
            eq(authIdentities.userId, id),
            eq(authIdentities.provider, 'password')
          )
        );
      console.log(`[Admin Reset] Auth identity updated: userId=${id} passwordSetAt=null (invited state)`);

      // Set mustSetPassword flag
      await db
        .update(users)
        .set({ mustSetPassword: true })
        .where(eq(users.id, id));

      // Resend invite email asynchronously
      setImmediate(async () => {
        console.log(`[Admin Reset] Email attempted: to=${user.email} orgId=${organizationId}`);
        try {
          const appUrl = getPublicWebOrigin() || 'https://www.printershero.com';
          console.log(`[Admin Reset] Login link base: ${appUrl}`);

          const msgId = await emailService.sendEmail(organizationId, {
            to: user.email!,
            subject: "Your PrintersHero Password Has Been Reset",
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                <h2>Password Reset</h2>
                <p>Your password for PrintersHero has been reset by an administrator.</p>

                <h3>Your New Login Credentials</h3>
                <p><strong>Email:</strong> ${user.email}</p>
                <p><strong>Temporary Password:</strong> <code>${tempPassword}</code></p>

                <p>
                  <a href="${appUrl}/login" style="background-color: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; display: inline-block;">
                    Log In to PrintersHero
                  </a>
                </p>

                <p style="color: #ef4444; font-weight: bold;">
                  You will be prompted to set a new password after logging in.
                </p>
              </div>
            `,
          });

          console.log(`[Admin Reset] Email sent: to=${user.email} messageId=${msgId}`);
        } catch (emailError: any) {
          console.error(`[Admin Reset] Email failed: to=${user.email} error=${emailError?.message}`);
        }
      });

      res.json({
        success: true,
        message: "Password reset successfully. User will receive an email with new credentials."
      });
    } catch (error) {
      console.error("Error resetting user password:", error);
      res.status(500).json({ message: "Failed to reset password" });
    }
  });
}
