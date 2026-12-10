import { z } from "zod";

export const SHOP_INSTRUCTION_LIMIT = 20;

export const shopInstructionFields = z.object({
  title: z.string().trim().min(1).max(100),
  instruction: z.string().trim().min(1).max(1500),
  enabled: z.boolean(),
}).strict();

export const shopInstructionInput = shopInstructionFields.extend({
  id: z.string().uuid().optional(),
  revision: z.number().int().positive().optional(),
}).strict().refine(value => Boolean(value.id) === Boolean(value.revision), { message: "An edit needs its saved revision." });

export type ShopInstructionFields = z.infer<typeof shopInstructionFields>;
export type ShopInstruction = ShopInstructionFields & { id: string; revision: number; updatedAt: string; updatedBy: string };
export type ShopInstructionPromptEntry = Pick<ShopInstruction, "id" | "title" | "instruction">;

export const shopInstructionUseSchema = z.object({
  id: z.string().uuid(),
  reason: z.string().trim().min(1).max(240),
});

export function resolveShopInstructionUses(
  supplied: readonly ShopInstructionPromptEntry[],
  uses: readonly z.infer<typeof shopInstructionUseSchema>[] = [],
) {
  const byId = new Map(supplied.map(entry => [entry.id, entry.title]));
  return [...new Map(uses.flatMap(use => {
    const title = byId.get(use.id);
    return title ? [[use.id, { title, reason: use.reason }] as const] : [];
  })).values()];
}
