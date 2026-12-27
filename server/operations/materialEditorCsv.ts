import { and, eq } from 'drizzle-orm';
import Papa from 'papaparse';
import { z } from 'zod';
import { fromZodError } from 'zod-validation-error';
import { insertMaterialSchema, materials, updateMaterialSchema, vendors } from '@shared/schema';
import { db } from '../db';
import { materialSourceInput, readMaterialCsv } from '../services/materialCsvSource';
import { InventoryRepository } from '../storage/inventory.repo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { canAdministerInventory, inventoryReviewRevision, toPublicMaterial } from './inventory';

// The Material editor CSV uses title-case columns. Data Manager uses its separate batch format.
export const materialEditorCsvTemplate = defineStaffRead({
  id: 'materials.csvTemplate',
  description: 'Download the native material import template',
  transports: [{ method: 'GET', path: '/api/materials/csv-template' }],
  input: z.object({}).strict(),
  available: canAdministerInventory,
  authorize: () => {},
  async read() {
    const templateData = [
      {
        'Material ID': '',
        Name: '13oz Vinyl',
        SKU: 'VINYL-13OZ',
        'Material Form': 'roll',
        Category: 'Vinyl',
        'Inventory Unit': 'square_foot',
        'Vendor Cost Unit': 'square_foot',
        'Consumption Unit': 'square_foot',
        Width: '54',
        Height: '',
        Thickness: '',
        'Thickness Unit': 'mil',
        Color: 'White',
        'Cost Per Unit': '0.2500',
        'Stock Quantity': '0',
        'Min Stock Alert': '0',
        'Is Active': 'true',
        'Preferred Vendor ID': '',
        'Vendor SKU': '',
        'Vendor Cost Per Unit': '',
        'Roll Length Ft': '150',
        'Cost Per Roll': '225.00',
        'Edge Waste In Per Side': '0',
        'Lead Waste Ft': '0',
        'Tail Waste Ft': '0',
      },
    ];
    return Papa.unparse(templateData);
  },
});

export const materialEditorCsvExport = defineStaffRead({
  id: 'materials.exportLegacy',
  description: 'Export materials in the staff material editor CSV format',
  transports: [{ method: 'GET', path: '/api/materials/export' }],
  input: z.object({}).strict(),
  available: canAdministerInventory,
  authorize: () => {},
  async read({ organizationId }) {
    const list = await new InventoryRepository(db).getAllMaterials(organizationId);

    const exportData = (list || []).map((m) => ({
      'Material ID': m.id,
      Name: m.name || '',
      SKU: m.sku || '',
      'Material Form': m.materialForm || '',
      Category: m.category || '',
      'Inventory Unit': m.inventoryUnit || '',
      'Vendor Cost Unit': m.vendorCostUnit || '',
      'Consumption Unit': m.consumptionUnit || '',
      Width: m.width ?? '',
      Height: m.height ?? '',
      Thickness: m.thickness ?? '',
      'Thickness Unit': m.thicknessUnit ?? '',
      Color: m.color ?? '',
      'Cost Per Unit': m.costPerUnit ?? '',
      'Stock Quantity': m.stockQuantity ?? '',
      'Min Stock Alert': m.minStockAlert ?? '',
      'Is Active': m.isActive === false ? 'false' : 'true',
      'Preferred Vendor ID': m.preferredVendorId ?? '',
      'Vendor SKU': m.vendorSku ?? '',
      'Vendor Cost Per Unit': m.vendorCostPerUnit ?? '',
      'Roll Length Ft': m.rollLengthFt ?? '',
      'Cost Per Roll': m.costPerRoll ?? '',
      'Edge Waste In Per Side': m.edgeWasteInPerSide ?? '',
      'Lead Waste Ft': m.leadWasteFt ?? '',
      'Tail Waste Ft': m.tailWasteFt ?? '',
    }));

    return Papa.unparse(exportData);
  },
});

async function planMaterialEditorImport(actor: StaffOperationActor, sourceId: string, tx?: StaffOperationTransaction) {
  const { organizationId } = actor;
  const source = await readMaterialCsv(actor, sourceId, tx);
  const inventory = new InventoryRepository(tx ?? db);
  const parseResult = Papa.parse(source.csvText, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (header: string) => header.trim(),
  });

  if (parseResult.errors.length > 0) {
    throw Object.assign(new StaffOperationError(400, 'CSV parsing failed'), { errors: parseResult.errors.map(error => error.message) });
  }

  const rows = parseResult.data as Record<string, string>[];
  if (rows.length === 0) {
    throw new StaffOperationError(400, 'CSV must contain at least one data row');
  }

  const parseBool = (v: unknown) => {
    if (v == null) return undefined;
    const s = String(v).trim().toLowerCase();
    if (s === '') return undefined;
    if (['true', '1', 'yes', 'y'].includes(s)) return true;
    if (['false', '0', 'no', 'n'].includes(s)) return false;
    return undefined;
  };

  const parseNum = (v: unknown) => {
    if (v == null) return undefined;
    const s = String(v).trim();
    if (s === '') return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
  };

  let created = 0;
  let updated = 0;
  let skipped = 0;
  const rowErrors: Array<{ row: number; message: string }> = [];
  const changes: Array<{ row: number; materialId: string | null; before: unknown; after: Record<string, unknown>; input: z.infer<typeof updateMaterialSchema> }> = [];
  const previous = new Map<string, typeof materials.$inferSelect>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const materialId = (row['Material ID'] || row['ID'] || '').trim();
    const name = (row['Name'] || '').trim();
    const sku = (row['SKU'] || '').trim();
    const materialForm = (row['Material Form'] || '').trim();
    const inventoryUnit = (row['Inventory Unit'] || '').trim();
    const consumptionUnit = (row['Consumption Unit'] || '').trim();

    if (!name || !sku || !materialForm || !inventoryUnit || !consumptionUnit) {
      skipped++;
      rowErrors.push({ row: i + 2, message: 'Name, SKU, Material Form, Inventory Unit, and Consumption Unit are required.' });
      continue;
    }

    const payload = {
      name,
      sku,
      materialForm,
      category: (row['Category'] || '').trim() || undefined,
      inventoryUnit,
      vendorCostUnit: (row['Vendor Cost Unit'] || '').trim() || undefined,
      consumptionUnit,
      width: parseNum(row['Width']),
      height: parseNum(row['Height']),
      thickness: parseNum(row['Thickness']),
      thicknessUnit: (row['Thickness Unit'] || '').trim() || undefined,
      color: (row['Color'] || '').trim() || undefined,
      costPerUnit: parseNum(row['Cost Per Unit']),
      stockQuantity: parseNum(row['Stock Quantity']),
      minStockAlert: parseNum(row['Min Stock Alert']),
      isActive: parseBool(row['Is Active']),
      preferredVendorId: (row['Preferred Vendor ID'] || '').trim() || undefined,
      vendorSku: (row['Vendor SKU'] || '').trim() || undefined,
      vendorCostPerUnit: parseNum(row['Vendor Cost Per Unit']),
      rollLengthFt: parseNum(row['Roll Length Ft']),
      costPerRoll: parseNum(row['Cost Per Roll']),
      edgeWasteInPerSide: parseNum(row['Edge Waste In Per Side']),
      leadWasteFt: parseNum(row['Lead Waste Ft']),
      tailWasteFt: parseNum(row['Tail Waste Ft']),
    };

    try {
      if (payload.preferredVendorId) {
        const [vendor] = await (tx ?? db).select({ id: vendors.id }).from(vendors)
          .where(and(eq(vendors.organizationId, organizationId), eq(vendors.id, payload.preferredVendorId)));
        if (!vendor) throw new Error('Preferred vendor not found');
      }
      if (materialId) {
        const existing = previous.get(materialId) ?? await inventory.getMaterialById(organizationId, materialId);
        if (!existing) throw new Error('Material not found');
        const parsedUpdate = updateMaterialSchema.parse(payload);
        // Legacy sell-pricing fields are excluded from operational Material validation.
        insertMaterialSchema.parse({ ...toPublicMaterial(existing), ...parsedUpdate, type: parsedUpdate.materialForm ?? existing.type });
        const after = inventory.prepareUpdate(existing, parsedUpdate);
        changes.push({ row: i + 2, materialId, before: { stockQuantity: existing.stockQuantity, costPerUnit: existing.costPerUnit, version: existing.updatedAt }, after, input: parsedUpdate });
        previous.set(materialId, { ...existing, ...after });
        updated++;
      } else {
        const parsedCreate = insertMaterialSchema.parse(payload);
        const { organizationId: _orgId, ...materialData } =
          parsedCreate as typeof parsedCreate & { organizationId?: string };
        changes.push({ row: i + 2, materialId: null, before: null, after: inventory.prepareCreate(materialData), input: materialData });
        created++;
      }
    } catch (err: any) {
      const message = err instanceof z.ZodError ? fromZodError(err).message : (err?.message || 'Unknown error');
      rowErrors.push({ row: i + 2, message });
    }
  }

  return { source: { sourceId, filename: source.filename, sha256: source.sha256 }, changes, imported: { created, updated, skipped }, errors: rowErrors };
}

export const materialEditorCsvImport = defineStaffProtected({
  id: 'materials.importCsv',
  description: 'Validate or apply staff material-editor CSV rows from a staged original',
  transports: [{ method: 'POST', path: '/api/materials/import' }],
  input: materialSourceInput.extend({ dryRun: z.boolean().default(false) }),
  available: canAdministerInventory,
  authorize: () => {},
  version: '1',
  effects: ['Apply valid reviewed rows, including stock and costs; dry run does not write to materials'],
  async preview(actor, { sourceId, dryRun }, tx) {
    const plan = await planMaterialEditorImport(actor, sourceId, tx);
    const details = { ...plan, changes: plan.changes.map(({ input, ...change }) => change), dryRun };
    return {
      revision: inventoryReviewRevision(details),
      summary: `${dryRun ? 'Validate' : 'Apply'} ${plan.changes.length} material CSV rows`,
      details,
    };
  },
  async execute(actor, { sourceId, dryRun }, tx) {
    const { imported, errors, changes } = await planMaterialEditorImport(actor, sourceId, tx);
    if (!dryRun) {
      for (const change of changes) {
        // A failed row rolls back to its savepoint. The caller owns the transaction.
        try {
          await tx.transaction(async savepoint => {
            const repo = new InventoryRepository(savepoint);
            if (change.materialId) await repo.updateMaterial(actor.organizationId, change.materialId, change.input);
            else await repo.createMaterial(actor.organizationId, insertMaterialSchema.parse(change.input));
          });
        } catch (error) {
          imported[change.materialId ? 'updated' : 'created']--;
          errors.push({ row: change.row, message: error instanceof Error ? error.message : 'Unknown error' });
        }
      }
    }
    return { message: dryRun ? 'Material import validated' : 'Materials imported successfully', imported, errors };
  },
});
