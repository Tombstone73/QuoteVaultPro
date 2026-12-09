/**
 * importJobs.routes.ts
 *
 * Enterprise Import Jobs (Validate → Apply) routes extracted from server/routes.ts.
 *
 * Routes:
 *   POST /api/import/jobs/validate
 *   GET  /api/import/jobs/:id
 *   POST /api/import/jobs/:id/apply
 *
 * Placement: server/routes/importJobs.routes.ts
 * Registered by: server/routes.ts via registerImportJobRoutes
 */

import type { Express } from "express";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { CustomersRepository } from '../storage/customers.repo';
import { ImportRepository } from '../storage/import.repo';
import { InventoryRepository } from '../storage/inventory.repo';
import { importJobReceipt } from '../operations/staffBatchReceipt';
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { stageMaterialCsv, readMaterialCsv } from '../services/materialCsvSource';
import {
  insertCustomerSchemaRefined,
  updateCustomerSchema,
  insertMaterialSchema,
  updateMaterialSchema,
  importJobs, materials, vendors,
} from "@shared/schema";
import {
  type ImportApplyMode,
  parseCsvOrThrow,
  parseBool,
  parseNum,
  parseTaxRateOverride,
  pickOverrideFiltered,
  buildOverridePatch,
} from "../utils/csvImportUtils";

const mode = z.enum(['MERGE_RESPECT_OVERRIDES', 'MERGE_AND_SET_OVERRIDES']);
const resource = z.enum(['customers', 'materials', 'products']);
const validateInput = z.object({ sourceId: z.string().uuid(), resource, applyMode: mode.optional() }).strict();
const target = z.object({ jobId: z.string().min(1) }).strict();
const applyInput = target.extend({ applyMode: mode.optional() });
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function getFirstRowValue(row: Record<string, string>, keys: string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return "";
}

function getTrimmedRowValue(row: Record<string, string>, keys: string[]): string {
  return getFirstRowValue(row, keys).trim();
}

async function vendorAvailable(organizationId: string, vendorId?: string, tx?: StaffOperationTransaction) {
  if (!vendorId) return true;
  const q = (tx ?? db).select({id:vendors.id}).from(vendors).where(and(eq(vendors.organizationId,organizationId),eq(vendors.id,vendorId)));
  return (await (tx ? q.for('share') : q)).length > 0;
}

async function customerPlan(organizationId: string, normalized: any, applyMode: ImportApplyMode, tx?: StaffOperationTransaction) {
  const { identifiers, ...fields } = normalized;
  const repo = new CustomersRepository(tx);
  const patch = updateCustomerSchema.parse(fields);
  let existing;
  if (identifiers.customerId) existing = await repo.getCustomerById(organizationId, identifiers.customerId);
  else if (patch.externalAccountingId) existing = (await repo.getAllCustomers(organizationId)).find(c => c.externalAccountingId === patch.externalAccountingId);
  else if (patch.email) existing = (await repo.getAllCustomers(organizationId,{search:patch.email})).find(c => c.email === patch.email);
  if (!existing) {
    const data = insertCustomerSchemaRefined.parse(fields);
    return {action:'create' as const, data, overrides:applyMode === 'MERGE_AND_SET_OVERRIDES' ? buildOverridePatch(data) : undefined};
  }
  const data = applyMode === 'MERGE_RESPECT_OVERRIDES' ? pickOverrideFiltered(existing,patch) : {...patch,qbFieldOverrides:{...(existing.qbFieldOverrides as Record<string,boolean>),...buildOverridePatch(patch)}};
  const before = Object.fromEntries(Object.keys(data).map(k => [k,existing[k as keyof typeof existing]]));
  return {action:'update' as const, id:existing.id, before, data};
}

export function registerImportJobRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdmin: any;
  },
): void {
  const { isAuthenticated, tenantContext, isAdmin } = middleware;

  const operations = staffOperationsFor(app);
  const available = (actor: StaffOperationActor) => ['owner', 'admin'].includes(actor.organizationRole ?? '');
  async function validate(actor: StaffOperationActor, parsed: z.infer<typeof validateInput>, tx?: StaffOperationTransaction) {
      const source = await readMaterialCsv(actor, parsed.sourceId, tx);
      const rows = parseCsvOrThrow(source.csvText);

      let validCount = 0;
      let invalidCount = 0;
      let skippedCount = 0;

      const jobRows: Array<{ rowNumber: number; status: any; rawJson: any; normalizedJson?: any; error?: string | null }> = [];

      if (parsed.resource === 'customers') {
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const rowNumber = i + 2;

          const companyName = (row['Company Name'] || '').trim();
          if (!companyName) {
            skippedCount++;
            jobRows.push({ rowNumber, status: 'skipped', rawJson: row, error: 'Missing Company Name' });
            continue;
          }

          const normalized: any = {
            companyName,
            customerType: (row['Customer Type'] || '').trim() || undefined,
            email: (row['Email'] || row['email'] || '').trim() || undefined,
            phone: (row['Phone'] || '').trim() || undefined,
            website: (row['Website'] || '').trim() || undefined,

            billingStreet1: (row['Billing Street 1'] || '').trim() || undefined,
            billingStreet2: (row['Billing Street 2'] || '').trim() || undefined,
            billingCity: (row['Billing City'] || '').trim() || undefined,
            billingState: (row['Billing State'] || '').trim() || undefined,
            billingPostalCode: (row['Billing Postal Code'] || '').trim() || undefined,
            billingCountry: (row['Billing Country'] || '').trim() || undefined,

            shippingStreet1: (row['Shipping Street 1'] || '').trim() || undefined,
            shippingStreet2: (row['Shipping Street 2'] || '').trim() || undefined,
            shippingCity: (row['Shipping City'] || '').trim() || undefined,
            shippingState: (row['Shipping State'] || '').trim() || undefined,
            shippingPostalCode: (row['Shipping Postal Code'] || '').trim() || undefined,
            shippingCountry: (row['Shipping Country'] || '').trim() || undefined,

            taxId: (row['Tax ID'] || '').trim() || undefined,
            creditLimit: parseNum(row['Credit Limit']),
            pricingTier: (row['Pricing Tier'] || '').trim() || undefined,
            defaultDiscountPercent: parseNum(row['Default Discount %']),
            defaultMarkupPercent: parseNum(row['Default Markup %']),
            defaultMarginPercent: parseNum(row['Default Margin %']),
            productVisibilityMode: (row['Product Visibility Mode'] || '').trim() || undefined,

            isTaxExempt: parseBool(row['Is Tax Exempt']),
            taxRateOverride: parseTaxRateOverride(row['Tax Rate Override']),
            taxExemptReason: (row['Tax Exempt Reason'] || '').trim() || undefined,
            taxExemptCertificateRef: (row['Tax Exempt Certificate Ref'] || '').trim() || undefined,

            isActive: parseBool(row['Is Active']),
            status: (row['Status'] || '').trim() || undefined,
            notes: (row['Notes'] || '').trim() || undefined,

            externalAccountingId: (row['External Accounting ID'] || '').trim() || undefined,
          };

          // Identifiers used on apply
          const identifiers = {
            customerId: (row['Customer ID'] || row['ID'] || '').trim() || undefined,
          };

          try {
            // Use refined schema to validate create-like payload (strongest validation).
            insertCustomerSchemaRefined.parse(normalized);
            validCount++;
            jobRows.push({ rowNumber, status: 'valid', rawJson: row, normalizedJson: { identifiers, ...normalized }, error: null });
          } catch (err: any) {
            invalidCount++;
            const message = err instanceof z.ZodError ? fromZodError(err).message : (err?.message || 'Invalid row');
            jobRows.push({ rowNumber, status: 'invalid', rawJson: row, normalizedJson: { identifiers, ...normalized }, error: message });
          }
        }
      } else if (parsed.resource === 'materials') {
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const rowNumber = i + 2;
          const name = getTrimmedRowValue(row, ['Name', 'material_name']);
          const sku = getTrimmedRowValue(row, ['SKU', 'sku']);
          const materialForm = getTrimmedRowValue(row, ['Material Form', 'material_form']);
          const inventoryUnit = getTrimmedRowValue(row, ['Inventory Unit', 'inventory_unit']);
          const consumptionUnit = getTrimmedRowValue(row, ['Consumption Unit', 'consumption_unit']);

          if (!name || !sku || !materialForm || !inventoryUnit || !consumptionUnit) {
            skippedCount++;
            jobRows.push({ rowNumber, status: 'skipped', rawJson: row, error: 'Missing required fields (Name, SKU, Material Form, Inventory Unit, Consumption Unit)' });
            continue;
          }

          const normalized: any = {
            name,
            sku,
            materialForm,
            category: getTrimmedRowValue(row, ['Category', 'category']) || undefined,
            inventoryUnit,
            vendorCostUnit: getTrimmedRowValue(row, ['Vendor Cost Unit', 'vendor_cost_unit']) || undefined,
            consumptionUnit,
            width: parseNum(getFirstRowValue(row, ['Width', 'width'])),
            height: parseNum(getFirstRowValue(row, ['Height', 'height'])),
            thickness: parseNum(getFirstRowValue(row, ['Thickness', 'thickness'])),
            thicknessUnit: getTrimmedRowValue(row, ['Thickness Unit', 'thickness_unit']) || undefined,
            color: getTrimmedRowValue(row, ['Color', 'color']) || undefined,
            costPerUnit: parseNum(getFirstRowValue(row, ['Cost Per Unit', 'cost_per_unit'])),
            stockQuantity: parseNum(getFirstRowValue(row, ['Stock Quantity', 'stock_quantity'])),
            minStockAlert: parseNum(getFirstRowValue(row, ['Min Stock Alert', 'reorder_point'])),
            isActive: parseBool(getFirstRowValue(row, ['Is Active', 'active'])),
            preferredVendorId: getTrimmedRowValue(row, ['Preferred Vendor ID', 'preferred_vendor_id']) || undefined,
            vendorSku: getTrimmedRowValue(row, ['Vendor SKU', 'vendor_sku']) || undefined,
            vendorCostPerUnit: parseNum(getFirstRowValue(row, ['Vendor Cost Per Unit', 'vendor_cost_per_unit'])),
            rollLengthFt: parseNum(getFirstRowValue(row, ['Roll Length Ft', 'roll_length_ft'])),
            costPerRoll: parseNum(getFirstRowValue(row, ['Cost Per Roll', 'cost_per_roll'])),
            edgeWasteInPerSide: parseNum(getFirstRowValue(row, ['Edge Waste In Per Side', 'edge_waste_in_per_side'])),
            leadWasteFt: parseNum(getFirstRowValue(row, ['Lead Waste Ft', 'lead_waste_ft'])),
            tailWasteFt: parseNum(getFirstRowValue(row, ['Tail Waste Ft', 'tail_waste_ft'])),
          };

          const identifiers = {
            materialId: getTrimmedRowValue(row, ['Material ID', 'material_id', 'ID', 'id']) || undefined,
          };

          try {
            insertMaterialSchema.parse(normalized);
            validCount++;
            jobRows.push({ rowNumber, status: 'valid', rawJson: row, normalizedJson: { identifiers, ...normalized }, error: null });
          } catch (err: any) {
            invalidCount++;
            const message = err instanceof z.ZodError ? fromZodError(err).message : (err?.message || 'Invalid row');
            jobRows.push({ rowNumber, status: 'invalid', rawJson: row, normalizedJson: { identifiers, ...normalized }, error: message });
          }
        }
      } else {
        // Products: use existing endpoints for now; create a job with a clear message.
        invalidCount = rows.length;
        for (let i = 0; i < rows.length; i++) {
          jobRows.push({ rowNumber: i + 2, status: 'invalid', rawJson: rows[i], error: 'Products import via Import Jobs not implemented yet. Use /api/products/import.' });
        }
      }

      const summary = {
        source: { id: source.id, sha256: source.sha256, filename: source.filename },
        totalRows: rows.length,
        valid: validCount,
        invalid: invalidCount,
        skipped: skippedCount,
      };

      return { summary, jobRows };
  }
  operations.register(defineStaffProtected({ id: 'importJobs.validate', description: 'Validate a staged original CSV using native enterprise import rules', input: validateInput,
    transports: [{ method: 'POST', path: '/api/import/jobs/validate' }], available, authorize: () => {}, version: '1', effects: ['Create import job and stage validated, skipped and invalid rows; no business records changed'],
    async preview(a,i,tx) { const {summary,jobRows} = await validate(a,i,tx); return { summary: `Validate ${summary.totalRows} ${i.resource} rows`, revision: digest([i,summary,jobRows]), details: { ...summary, resource: i.resource, applyMode: i.applyMode ?? 'MERGE_RESPECT_OVERRIDES' } }; },
    async execute(actor,i,tx) {
      const {summary,jobRows} = await validate(actor,i,tx);
      const repo = new ImportRepository(tx);
      const applyMode = i.applyMode ?? 'MERGE_RESPECT_OVERRIDES';
      const job = await repo.createJob({ organizationId: actor.organizationId, resource: i.resource, applyMode, createdByUserId: actor.userId, sourceFilename: summary.source.filename, summaryJson: summary });
      await repo.addJobRows(actor.organizationId,job.id,jobRows);

      const invalidRows = jobRows.filter((r) => r.status === 'invalid').slice(0, 100);

      return importJobReceipt({
        success: true,
        data: {
          job: { ...job, summaryJson: summary, applyMode },
          summary,
          invalidPreview: invalidRows.map((r) => ({ rowNumber: r.rowNumber, error: r.error })),
        },
      },job.id);
    } }));
  async function state(organizationId: string, jobId: string, tx?: StaffOperationTransaction) {
    const q = (tx ?? db).select().from(importJobs).where(and(eq(importJobs.organizationId, organizationId), eq(importJobs.id, jobId)));
    const [job] = await (tx ? q.for('update') : q);
    if (!job) throw new StaffOperationError(404, 'Import job not found');
    return job;
  }
  operations.register(defineStaffRead({ id: 'importJobs.read', description: 'Read enterprise import validation results and original rows', input: target,
    transports: [{ method: 'GET', path: '/api/import/jobs/:id' }], available, authorize: () => {}, async read({organizationId},{jobId}) {
      const job = await state(organizationId,jobId);
      const rows = await new ImportRepository().listJobRows(organizationId, job.id, { limit: 200 });
      return { success: true, data: { job, rows } };
    } }));
  async function applyState(organizationId: string, body: z.infer<typeof applyInput>, tx?: StaffOperationTransaction) {
      const job = await state(organizationId, body.jobId, tx);

      const applyMode: ImportApplyMode = (body.applyMode ?? (job.applyMode as any) ?? 'MERGE_RESPECT_OVERRIDES');
      const rows = await new ImportRepository(tx).listJobRows(organizationId, job.id, { limit: 5000 });

      const validRows = rows.filter((r: any) => r.status === 'valid');
      return {job, applyMode, validRows};
  }
  operations.register(defineStaffProtected({ id: 'importJobs.apply', description: 'Apply valid native import rows, respecting customer overrides and material identifiers', input: applyInput,
    transports: [{ method: 'POST', path: '/api/import/jobs/:id/apply' }], available, authorize: async (a,i,tx) => { await state(a.organizationId,i.jobId,tx); }, version: '1', effects: ['Create or update reviewed records; successful rows marked applied; failed rows remain retryable'],
    async preview({organizationId},i,tx) {
      const {job,applyMode,validRows} = await applyState(organizationId,i,tx);
      const inventory = new InventoryRepository(tx ?? db);
      const changes = [];
      const priorMaterials = new Map<string, typeof materials.$inferSelect>();
      for (const row of validRows) {
        const { identifiers, ...fields } = row.normalizedJson as any;
        if (job.resource === 'customers') { changes.push({rowNumber: row.rowNumber, ...await customerPlan(organizationId,row.normalizedJson,applyMode,tx)}); continue; }
        if (job.resource !== 'materials') continue;
        const materialId = identifiers.materialId || null;
        if (!await vendorAvailable(organizationId,fields.preferredVendorId,tx)) { changes.push({rowNumber:row.rowNumber,materialId,error:'Preferred vendor not found'}); continue; }
        const q = (tx ?? db).select().from(materials).where(and(eq(materials.organizationId,organizationId),eq(materials.id,materialId ?? '')));
        const existing = priorMaterials.get(materialId) ?? (materialId ? (await (tx ? q.for('update') : q))[0] : undefined);
        if (materialId && !existing) { changes.push({rowNumber: row.rowNumber, materialId, error: 'Material not found'}); continue; }
        const after = existing ? inventory.prepareUpdate(existing,updateMaterialSchema.parse(fields)) : inventory.prepareCreate(insertMaterialSchema.parse(fields));
        const before = existing ? Object.fromEntries(Object.keys(after).map(key => [key,existing[key as keyof typeof existing]])) : null;
        changes.push({rowNumber: row.rowNumber, action: existing ? 'update' : 'create', materialId, before, after});
        if (existing) priorMaterials.set(materialId,{...existing,...after});
      }
      const details = {jobId: job.id, resource: job.resource, applyMode, summary: job.summaryJson, changes};
      return {summary: `Apply ${validRows.length} valid ${job.resource} rows`, details, revision: digest([job,validRows,changes])};
    },
    async execute({organizationId},i,tx) {
      const {job,applyMode,validRows} = await applyState(organizationId,i,tx);

      let created = 0;
      let updated = 0;
      let skipped = 0;
      const appliedRowIds: string[] = [];
      const applyErrors: Array<{ rowNumber: number; error: string }> = [];

      if (job.resource === 'customers') {
        for (const r of validRows) {
          const normalized = (r.normalizedJson || {}) as any;
          try {
            const action = await tx.transaction(async rowTx => {
              const storage = new CustomersRepository(rowTx);
              const plan = await customerPlan(organizationId,normalized,applyMode,rowTx);
              if (plan.action === 'update') {
                await storage.updateCustomer(organizationId,plan.id,plan.data);
                return 'updated';
              }
              const {customer} = await storage.createCustomerWithPrimaryContact(organizationId,{customer:plan.data,primaryContact:null});
              if (plan.overrides) await storage.updateCustomer(organizationId,customer.id,{qbFieldOverrides:plan.overrides});
              return 'created';
            });
            if (action === 'created') created++; else updated++;
            appliedRowIds.push(r.id);
          } catch (err: any) {
            const message = err instanceof z.ZodError ? fromZodError(err).message : (err?.message || 'Apply failed');
            applyErrors.push({ rowNumber: r.rowNumber, error: message });
          }
        }
      } else if (job.resource === 'materials') {
        for (const r of validRows) {
          const normalized = (r.normalizedJson || {}) as any;
          const identifiers = normalized.identifiers || {};
          const materialId = (identifiers.materialId || '').trim();

          try {
            await tx.transaction(async rowTx => {
              const storage = new InventoryRepository(rowTx);
              const { identifiers: _ident, ...fields } = normalized;
              if (!await vendorAvailable(organizationId,fields.preferredVendorId,rowTx)) throw new Error('Preferred vendor not found');
              if (materialId) await storage.updateMaterial(organizationId,materialId,updateMaterialSchema.parse(fields));
              else await storage.createMaterial(organizationId,insertMaterialSchema.parse(fields));
            });
            if (materialId) updated++; else created++;
            appliedRowIds.push(r.id);
          } catch (err: any) {
            const message = err instanceof z.ZodError ? fromZodError(err).message : (err?.message || 'Apply failed');
            applyErrors.push({ rowNumber: r.rowNumber, error: message });
          }
        }
      } else {
        skipped = validRows.length;
      }

      const jobs = new ImportRepository(tx);
      await jobs.markRowsApplied(organizationId, appliedRowIds);
      await jobs.updateJobStatus(organizationId, job.id, {
        status: applyErrors.length > 0 ? 'error' : 'applied',
        applyMode,
        summaryJson: {
          ...(job.summaryJson as any),
          applied: { created, updated, skipped, appliedRows: appliedRowIds.length, errors: applyErrors.length },
        },
      });

      return importJobReceipt({
        success: true,
        data: {
          jobId: job.id,
          applyMode,
          results: { created, updated, skipped, appliedRows: appliedRowIds.length, errors: applyErrors },
        },
      },job.id,{appliedRows:appliedRowIds.length, errors:applyErrors.length});
    } }));
  const guards = [isAuthenticated, tenantContext, isAdmin];
  const handle = (run: (req: import('express').Request) => Promise<unknown>): import('express').RequestHandler => async (req,res) => {
    try { res.json(await run(req)); } catch(error: any) {
      if (error instanceof StaffOperationError) res.status(error.status).json({message:error.message});
      else if (error instanceof z.ZodError) res.status(400).json({message:fromZodError(error).message});
      else if (error?.statusCode === 400) res.status(400).json({message:error.message, errors:error.errors?.map((e: Error) => e.message)});
      else { console.error('Import job failed',error); res.status(500).json({message:'Import job failed'}); }
    }
  };
  const sourceBody = z.object({csvData:z.string().min(1),sourceFilename:z.string().optional()}).strict();
  app.post('/api/import/jobs/source', ...guards, handle(async req => {
    const a = staffActorFromRequest(req), body = sourceBody.parse(req.body);
    if (!available(a)) throw new StaffOperationError(403,'Administrator required');
    return {success:true,data:await stageMaterialCsv(a,body.csvData,body.sourceFilename)};
  }));
  app.post('/api/import/jobs/validate', ...guards, handle(req => db.transaction(async tx => {
    const a = staffActorFromRequest(req);
    let input = req.body;
    if (input && typeof input === 'object' && 'csvData' in input) {
      const body = sourceBody.extend({resource,applyMode:mode.optional()}).parse(input);
      const source = await stageMaterialCsv(a,body.csvData,body.sourceFilename,tx);
      input = {sourceId:source.sourceId, resource:body.resource, applyMode:body.applyMode};
    }
    return operations.execute('importJobs.validate',a,input,tx);
  })));
  app.get('/api/import/jobs/:id', ...guards, handle(req => operations.read('importJobs.read',staffActorFromRequest(req),{jobId:req.params.id})));
  app.post('/api/import/jobs/:id/apply', ...guards, handle(req => db.transaction(tx => operations.execute('importJobs.apply',staffActorFromRequest(req),{...applyInput.omit({jobId:true}).parse(req.body ?? {}),jobId:req.params.id},tx))));
}
