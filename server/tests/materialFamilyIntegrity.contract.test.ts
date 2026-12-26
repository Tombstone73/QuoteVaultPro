import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "@jest/globals";

const root = path.resolve(process.cwd());
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

describe("material family integrity contracts", () => {
  const schema = read("shared/schema.ts");
  const routes = read("server/routes/orders.routes.ts");
  const catalog = read("server/routes/materialCatalog.routes.ts");
  const mutations = read("server/operations/materialFamilyMutations.ts");
  const assignmentService = read("server/services/materialFamilyAssignment.service.ts");
  const lifecycleService = read("server/services/materialFamilyLifecycle.service.ts");
  const materialService = read("server/services/materialMutation.service.ts");
  const familyCreationService = read("server/services/materialFamilyCreation.service.ts");

  test("keeps concrete Materials as the optional Family children", () => {
    const familyDeclaration = schema.slice(schema.indexOf('export const materialFamilies'), schema.indexOf('// Materials table'));
    expect(schema).toContain('materialFamilyId: varchar("material_family_id").references(() => materialFamilies.id, { onDelete: "set null" })');
    expect(schema).toContain('materialId: varchar("material_id").notNull().references(() => materials.id');
    expect(familyDeclaration).not.toContain('stockQuantity');
  });

  test("preserves Material rows when an assignment is removed", () => {
    expect(assignmentService).toContain('materialFamilyId: null');
    expect(assignmentService).toContain('tx.delete(materialVariantValues)');
    expect(assignmentService).not.toContain('tx.delete(materials)');
    expect(mutations).toContain('materialFamilyAssignmentService.assign');
  });

  test("enforces organization scope, dimension ownership, and inactive-family rejection", () => {
    expect(assignmentService).toContain('eq(materialFamilies.organizationId, input.organizationId)');
    expect(assignmentService).toContain('eq(materialFamilyVariantDimensions.materialFamilyId, family.id)');
    expect(assignmentService).toContain('Cannot assign a Material to an inactive Material Family');
    expect(assignmentService).toContain('MISSING_DIMENSION_VALUE');
  });

  test("keeps Family identifiers out of production and PBV2 Material references", () => {
    expect(schema).toContain('materialId: varchar("material_id").notNull().references(() => materials.id');
    // A Family identifier is legitimate on the organizational dimension table;
    // it must not leak into operational Material-reference tables.
    const familyIdFields = schema.match(/materialFamilyId: varchar\("material_family_id"\)/g) ?? [];
    expect(familyIdFields).toHaveLength(2);
    expect(schema).toContain('export const materialFamilyVariantDimensions = pgTable("material_family_variant_dimensions"');
    expect(schema).toContain('export const materials = pgTable("materials"');
  });

  test("delegates lifecycle and safe dimension mutations to the canonical service", () => {
    expect(mutations).toContain('materialFamilyLifecycleService.updateLifecycle');
    expect(mutations).toContain('materialFamilyLifecycleService.createDimension');
    expect(mutations).toContain('materialFamilyLifecycleService.updateDimension');
    expect(mutations).toContain('materialFamilyLifecycleService.removeDimension');
    expect(lifecycleService).toContain('materialVariantValues.dimensionId');
    expect(lifecycleService).toContain('DIMENSION_IN_USE');
    expect(lifecycleService).not.toContain('update(materials)');
  });

  test("delegates simple Material create and update validation to the canonical service", () => {
    expect(routes).toContain('materialMutationService.create');
    expect(routes).toContain('materialMutationService.update');
    expect(materialService).toContain('insertMaterialSchema.parse');
    expect(materialService).toContain('storage.createMaterial');
    expect(materialService).toContain('inventory.updateMaterial');
  });

  test("creates organizational Families and atomic concrete variants through canonical services", () => {
    expect(catalog).toContain('operations.register(createMaterialFamily)');
    expect(catalog).toContain('operations.register(createMaterialFamilyVariant)');
    expect(routes).toContain('registerMaterialFamilyMutationRoutes(app');
    expect(mutations).toContain('materialFamilyCreationService.createFamily');
    expect(mutations).toContain('materialFamilyCreationService.createVariant');
    expect(familyCreationService).toContain('tx.insert(materialFamilies)');
    expect(familyCreationService).toContain('materialFamilyLifecycleService.createDimension');
    expect(familyCreationService).toContain('materialMutationService.create');
    expect(familyCreationService).toContain('materialFamilyAssignmentService.assign');
    expect(familyCreationService).toContain('executor: tx');
    expect(familyCreationService).toContain('familyId: input.familyId');
    expect(familyCreationService).toContain('materialFamilyId: null');
    expect(familyCreationService).not.toContain('tx.insert(materials)');
  });
});
