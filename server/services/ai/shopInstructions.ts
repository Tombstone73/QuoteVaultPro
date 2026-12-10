import { and, asc, count, eq, sql } from "drizzle-orm";
import { organizations, organizationShopInstructions as instructions, users } from "@shared/schema";
import { SHOP_INSTRUCTION_LIMIT, shopInstructionInput, type ShopInstruction, type ShopInstructionPromptEntry } from "@shared/shopInstructions";
import { db } from "../../db";
import { StaffOperationError } from "../../operations";

export async function listShopInstructions(organizationId: string): Promise<ShopInstruction[]> {
  const rows = await db.select({
    id: instructions.id, title: instructions.title, instruction: instructions.instruction, enabled: instructions.enabled,
    revision: instructions.revision, updatedAt: instructions.updatedAt, email: users.email,
  }).from(instructions).leftJoin(users, eq(instructions.updatedByUserId, users.id))
    .where(eq(instructions.organizationId, organizationId)).orderBy(asc(instructions.title), asc(instructions.id));
  return rows.map(({ email, updatedAt, ...entry }) => ({ ...entry, updatedAt: updatedAt.toISOString(), updatedBy: email ?? "Former staff" }));
}

export async function listActiveShopInstructions(organizationId: string): Promise<ShopInstructionPromptEntry[]> {
  return db.select({ id: instructions.id, title: instructions.title, instruction: instructions.instruction })
    .from(instructions).where(and(eq(instructions.organizationId, organizationId), eq(instructions.enabled, true)))
    .orderBy(asc(instructions.title), asc(instructions.id)).limit(SHOP_INSTRUCTION_LIMIT);
}

export async function saveShopInstruction(organizationId: string, userId: string, raw: unknown) {
  const input = shopInstructionInput.safeParse(raw);
  if (!input.success) throw new StaffOperationError(400, "Enter a title and instruction within the field limits.");
  const { id, revision, ...fields } = input.data;
  await db.transaction(async tx => {
    if (id && revision != null) {
      const [updated] = await tx.update(instructions)
        .set({ ...fields, revision: sql`${instructions.revision} + 1`, updatedAt: new Date(), updatedByUserId: userId })
        .where(and(eq(instructions.organizationId, organizationId), eq(instructions.id, id), eq(instructions.revision, revision)))
        .returning({ id: instructions.id });
      if (!updated) throw new StaffOperationError(409, "This instruction changed. Reload the latest version before saving.");
      return;
    }
    await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId)).for("update");
    const [total] = await tx.select({ count: count() }).from(instructions).where(eq(instructions.organizationId, organizationId));
    if (total.count >= SHOP_INSTRUCTION_LIMIT) throw new StaffOperationError(409, "This shop has reached its instruction limit. Update an existing entry.");
    await tx.insert(instructions).values({ ...fields, organizationId, updatedByUserId: userId });
  });
  return listShopInstructions(organizationId);
}
