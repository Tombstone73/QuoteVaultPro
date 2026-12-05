import { z } from "zod";
export const semanticProductOperationsResultSchema = z.object({
  kind: z.literal("semantic_operations"),
  operations: z.array(z.discriminatedUnion("op", [
    z.object({ op: z.literal("set_product_name"), name: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("set_product_description"), description: z.string().trim().min(1).max(10_000) }).strict(),
    z.object({ op: z.literal("set_category"), category: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("set_material"), material: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("clear_material") }).strict(),
    z.object({ op: z.literal("set_measurement_mode"), mode: z.enum(["dimensions_required", "quantity_only"]) }).strict(),
    z.object({ op: z.literal("set_pricing_basis"), basis: z.enum(["per_piece", "per_square_foot"]) }).strict(),
    z.object({ op: z.literal("add_option_group"), optionGroup: z.string().trim().min(1).max(160), required: z.boolean(), selectionMode: z.enum(["single", "multiple"]) }).strict(),
    z.object({ op: z.literal("rename_option_group"), optionGroup: z.string().trim().min(1).max(160), name: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("add_option_value"), optionGroup: z.string().trim().min(1).max(160), value: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("add_text_input"), optionGroup: z.string().trim().min(1).max(160), label: z.string().trim().min(1).max(160), multiline: z.boolean(), required: z.boolean(), whenOptionGroup: z.string().trim().min(1).max(160).optional(), whenValue: z.string().trim().min(1).max(160).optional() }).strict(),
    z.object({ op: z.literal("set_option_rate"), optionGroup: z.string().trim().min(1).max(160), value: z.string().trim().min(1).max(160), priceCents: z.number().int().min(0).max(10_000_000), basis: z.enum(["per_piece", "per_square_foot"]).optional() }).strict(),
    z.object({ op: z.literal("set_option_quantity_tiers"), optionGroup: z.string().trim().min(1).max(160), basis: z.enum(["per_piece", "per_square_foot"]), rows: z.array(z.object({ value: z.string().trim().min(1).max(160), tiers: z.array(z.object({ minimumQuantity: z.number().int().positive(), priceCents: z.number().int().min(0).max(10_000_000) }).strict()).min(1) }).strict()).min(1) }).strict(),
    z.object({ op: z.literal("set_matrix_rate"), optionGroup: z.string().trim().min(1).max(160), value: z.string().trim().min(1).max(160), priceCents: z.number().int().min(0).max(10_000_000), basis: z.enum(["per_piece", "per_square_foot"]).optional() }).strict(),
    z.object({ op: z.literal("set_option_price_impact"), optionGroup: z.string().trim().min(1).max(160), value: z.string().trim().min(1).max(160), percent: z.number().finite().min(-100).max(100), replacesPercentageWhen: z.object({ optionGroup: z.string().trim().min(1).max(160), value: z.string().trim().min(1).max(160) }).strict().optional() }).strict(),
    z.object({ op: z.literal("set_option_group_availability"), optionGroup: z.string().trim().min(1).max(160), whenOptionGroup: z.string().trim().min(1).max(160), whenValue: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("set_option_default"), optionGroup: z.string().trim().min(1).max(160), value: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("remove_option_value"), optionGroup: z.string().trim().min(1).max(160), value: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("remove_option_group"), optionGroup: z.string().trim().min(1).max(160) }).strict(),
    z.object({ op: z.literal("set_scalar_price"), priceCents: z.number().int().min(0).max(10_000_000), basis: z.enum(["per_piece", "per_square_foot"]) }).strict(),
    // Preserve valid product details when a related detail cannot be represented
    // by the current Product Builder draft model.
    z.object({ op: z.literal("record_unsupported_detail"), detail: z.enum(["customer_specific_availability", "grommet_quantity"]) }).strict(),
    z.object({ op: z.literal("set_proof_requirement"), requiresProofApproval: z.boolean() }).strict(),
  ])).min(1).max(24),
}).strict();
export type SemanticProductOperationsResult = z.infer<typeof semanticProductOperationsResultSchema>;
