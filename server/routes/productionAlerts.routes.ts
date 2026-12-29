import type { Express } from "express";
import { and, asc, desc, eq, or } from "drizzle-orm";
import { z } from "zod";
import { fingerprint } from "../operations/readEvidence";
import { mcpPage } from "../services/mcp/readPage";
import { boundedStaffDocument } from "../operations/boundedStaffDocument";
import { defineStaffRead, defineStaffProtected, staffOperationsFor, staffActorFromRequest, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction, type StaffOperationTransport } from "../operations";

import {
  auditLogs,
  orderLineItems,
  orders,
  productionAlertSeverityValues,
  productionAlerts,
  productionAlertPresets,
  productionAlertStationValues,
  productionAlertStatusValues,
  productionAlertTypeValues,
  productionEvents,
  productionJobs,
} from "@shared/schema";

import { db } from "../db";
type Actor = StaffOperationActor & { displayName?: string | null };
type Executor = typeof db | StaffOperationTransaction;
const metadata = boundedStaffDocument(z.record(z.unknown())).optional().nullable();

const alertTypeSchema = z.enum(productionAlertTypeValues);
const alertSeveritySchema = z.enum(productionAlertSeverityValues);
const alertStationSchema = z.enum(productionAlertStationValues);
const alertStatusSchema = z.enum(productionAlertStatusValues);

const createProductionAlertSchema = z.object({
  orderId: z.string().trim().min(1).optional(),
  orderLineItemId: z.string().trim().min(1).optional(),
  lineItemId: z.string().trim().min(1).optional(),
  productionJobId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1, "Title is required").max(160),
  message: z.string().trim().max(2000).optional().nullable(),
  notes: z.string().trim().max(2000).optional().nullable(),
  alertType: alertTypeSchema.default("general_warning"),
  severity: alertSeveritySchema.default("warning"),
  visibleStations: z.array(alertStationSchema).min(1).max(5).default(["all"]),
  presetId: z.string().trim().min(1).optional().nullable(),
  metadata,
}).strict();

const productionAlertPresetPayloadSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  title: z.string().trim().min(1, "Title is required").max(160),
  message: z.string().trim().max(2000).optional().nullable(),
  notes: z.string().trim().max(2000).optional().nullable(),
  alertType: alertTypeSchema.default("general_warning"),
  severity: alertSeveritySchema.default("warning"),
  visibleStations: z.array(alertStationSchema).min(1).max(5).default(["all"]),
  isActive: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
  metadata,
}).strict();

const id = z.string().trim().min(1);
const productionAlertPresetPatchSchema = productionAlertPresetPayloadSchema.partial().extend({id}).refine(
  (value) => Object.keys(value).some(key => key !== 'id'),
  { message: "No preset fields to update" },
);

const listProductionAlertQuerySchema = z.object({
  orderId: z.string().trim().min(1).optional(),
  lineItemId: z.string().trim().min(1).optional(),
  orderLineItemId: z.string().trim().min(1).optional(),
  productionJobId: z.string().trim().min(1).optional(),
  station: alertStationSchema.optional(),
  status: alertStatusSchema.optional(),
}).strict();
const alertPresetListInput = z.object({includeInactive:z.boolean().optional()}).strict();

function getUserName(user: any): string | null {
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim();
  return name || user?.email || user?.claims?.email || user?.name || null;
}

function normalizeVisibleStations(value: unknown): string[] {
  if (!Array.isArray(value)) return ["all"];
  const stations = value.map((entry) => String(entry || "").trim().toLowerCase()).filter(Boolean);
  return stations.length ? Array.from(new Set(stations)) : ["all"];
}

function stationCanSeeAlert(alert: { visibleStations: unknown }, station?: string): boolean {
  if (!station) return true;
  const visibleStations = normalizeVisibleStations(alert.visibleStations);
  return visibleStations.includes("all") || visibleStations.includes(station);
}

function serializeAlert(row: typeof productionAlerts.$inferSelect) {
  return {
    id: row.id,
    orderId: row.orderId,
    orderLineItemId: row.orderLineItemId ?? null,
    productionJobId: row.productionJobId ?? null,
    title: row.title,
    message: row.message ?? null,
    alertType: row.alertType,
    severity: row.severity,
    visibleStations: normalizeVisibleStations(row.visibleStations),
    status: row.status,
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt ? new Date(row.createdAt as any).toISOString() : null,
    acknowledgedByUserId: row.acknowledgedByUserId ?? null,
    acknowledgedAt: row.acknowledgedAt ? new Date(row.acknowledgedAt as any).toISOString() : null,
    resolvedByUserId: row.resolvedByUserId ?? null,
    resolvedAt: row.resolvedAt ? new Date(row.resolvedAt as any).toISOString() : null,
    metadata: row.metadataJson ?? null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt as any).toISOString() : null,
  };
}

type Preset = typeof productionAlertPresets.$inferSelect;
function serializePreset(row: Omit<Preset,'createdAt'|'updatedAt'> & {createdAt:Preset['createdAt']|null;updatedAt:Preset['updatedAt']|null}) {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    message: row.message ?? null,
    alertType: row.alertType,
    severity: row.severity,
    visibleStations: normalizeVisibleStations(row.visibleStations),
    isActive: row.isActive,
    sortOrder: Number(row.sortOrder) || 0,
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt ? new Date(row.createdAt as any).toISOString() : null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt as any).toISOString() : null,
    metadata: row.metadataJson ?? null,
  };
}

const STARTER_ALERT_PRESETS = [
  {
    name: "Rick Red",
    title: "Rick Red",
    message: "Use Rick Red density preset in Onyx. Adjust reds before printing.",
    alertType: "color_match",
    severity: "critical",
    visibleStations: ["roll"],
    sortOrder: 10,
    starterKey: "rick_red",
  },
  {
    name: "PMS Match Required",
    title: "PMS Match Required",
    message: "Verify PMS/color match before production.",
    alertType: "pms_match",
    severity: "critical",
    visibleStations: ["roll", "flatbed"],
    sortOrder: 20,
    starterKey: "pms_match_required",
  },
  {
    name: "Customer Critical Color",
    title: "Customer Critical Color",
    message: "Customer is sensitive to color. Confirm color target before printing.",
    alertType: "customer_specific",
    severity: "critical",
    visibleStations: ["roll", "flatbed"],
    sortOrder: 30,
    starterKey: "customer_critical_color",
  },
  {
    name: "Laminate After Cure",
    title: "Laminate After Cure",
    message: "Allow print to cure before lamination.",
    alertType: "finishing_instruction",
    severity: "warning",
    visibleStations: ["roll"],
    sortOrder: 40,
    starterKey: "laminate_after_cure",
  },
  {
    name: "Print Back First",
    title: "Print Back First",
    message: "Print backside first per job setup.",
    alertType: "machine_setting",
    severity: "warning",
    visibleStations: ["flatbed"],
    sortOrder: 50,
    starterKey: "print_back_first",
  },
] as const;

type Starter = typeof STARTER_ALERT_PRESETS[number];
function starterValues(organizationId:string,preset:Starter) {
  return {
        organizationId,
        name: preset.name,
        title: preset.title,
        message: preset.message,
        alertType: preset.alertType,
        severity: preset.severity,
        visibleStations: [...preset.visibleStations],
        isActive: true,
        sortOrder: preset.sortOrder,
        metadataJson: {
          starterPreset: true,
          starterKey: preset.starterKey,
        },
  };
}

// A read-only handle, not a database row ID. Resolve only against this tenant's starter set.
function starterHandle(organizationId:string,preset:Starter) {
  return 'starter:'+fingerprint([organizationId,preset.starterKey]);
}
function virtualPreset(organizationId:string,preset:Starter) {
  return {...starterValues(organizationId,preset),id:starterHandle(organizationId,preset),createdAt:null,updatedAt:null,createdByUserId:null};
}

async function ensureStarterAlertPresets(organizationId: string, db: StaffOperationTransaction, starters:readonly Starter[]=STARTER_ALERT_PRESETS) {
  await db.insert(productionAlertPresets).values(starters.map(p=>starterValues(organizationId,p)))
    .onConflictDoNothing({
      target: [productionAlertPresets.organizationId, productionAlertPresets.name],
    });
}

async function writeAlertAudit(db: StaffOperationTransaction, args: {
  organizationId: string;
  userId: string | null;
  userName: string | null;
  actor: Actor;
  actionType: string;
  alert: typeof productionAlerts.$inferSelect;
  description: string;
  oldValues?: Record<string, any> | null;
  newValues?: Record<string, any> | null;
}) {
  await db.insert(auditLogs).values({
    organizationId: args.organizationId,
    userId: args.userId,
    userName: args.userName,
    actionType: args.actionType,
    entityType: "production_alert",
    entityId: args.alert.id,
    entityName: args.alert.title,
    description: args.description,
    oldValues: args.oldValues ?? null,
    newValues: args.newValues ?? serializeAlert(args.alert),
    ipAddress: args.actor.ipAddress,
    userAgent: args.actor.userAgent,
  });
}

async function writePresetAudit(db: StaffOperationTransaction, args: {
  organizationId: string;
  userId: string | null;
  userName: string | null;
  actor: Actor;
  actionType: string;
  preset: typeof productionAlertPresets.$inferSelect;
  description: string;
  oldValues?: Record<string, any> | null;
  newValues?: Record<string, any> | null;
}) {
  await db.insert(auditLogs).values({
    organizationId: args.organizationId,
    userId: args.userId,
    userName: args.userName,
    actionType: args.actionType,
    entityType: "production_alert_preset",
    entityId: args.preset.id,
    entityName: args.preset.name,
    description: args.description,
    oldValues: args.oldValues ?? null,
    newValues: args.newValues ?? serializePreset(args.preset),
    ipAddress: args.actor.ipAddress,
    userAgent: args.actor.userAgent,
  });
}

async function resolveAlertScope(db: Executor, args: {
  organizationId: string;
  orderId?: string;
  lineItemId?: string;
  productionJobId?: string;
}) {
  let orderId = args.orderId?.trim() || null;
  let orderLineItemId = args.lineItemId?.trim() || null;
  let productionJobId = args.productionJobId?.trim() || null;

  if (productionJobId) {
    const jobRows = await db
      .select({
        id: productionJobs.id,
        orderId: productionJobs.orderId,
        lineItemId: productionJobs.lineItemId,
      })
      .from(productionJobs)
      .where(and(eq(productionJobs.organizationId, args.organizationId), eq(productionJobs.id, productionJobId)))
      .limit(1);
    const job = jobRows[0];
    if (!job) return { error: "Production job not found" as const };
    orderId = job.orderId;
    orderLineItemId = orderLineItemId || job.lineItemId || null;
  }

  if (orderLineItemId) {
    const lineItemRows = await db
      .select({
        id: orderLineItems.id,
        orderId: orderLineItems.orderId,
      })
      .from(orderLineItems)
      .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
      .where(and(eq(orders.organizationId, args.organizationId), eq(orderLineItems.id, orderLineItemId)))
      .limit(1);
    const lineItem = lineItemRows[0];
    if (!lineItem) return { error: "Line item not found" as const };
    orderId = lineItem.orderId;
  }

  if (orderId) {
    const orderRows = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.organizationId, args.organizationId), eq(orders.id, orderId)))
      .limit(1);
    if (!orderRows[0]) return { error: "Order not found" as const };
  }

  if (!orderId) return { error: "orderId, lineItemId, or productionJobId is required" as const };

  return { orderId, orderLineItemId, productionJobId };
}

export function registerProductionAlertRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    assertInternalUser: (req: any, res: any) => boolean;
  },
): void {
  const { isAuthenticated, tenantContext, assertInternalUser } = middleware;

  const operations = staffOperationsFor(app);
  const policy = {available: () => true, authorize: () => {}};
  const presetPath = '/api/production-alert-presets', alertPath = '/api/production-alerts';
  type Schema = z.ZodType<Record<string, unknown>, z.ZodTypeDef, any>;
  function read<S extends Schema>(id: string, path: string, description: string, input: S, run: (actor: Actor, input: z.output<S>) => Promise<unknown>, mcpRead?: ReturnType<typeof mcpPage>) {
    operations.register(defineStaffRead({...policy,id,description,input,mcpRead,transports:[{method:'GET',path}],read:run}));
  }
  function write<S extends Schema>(id: string, method: StaffOperationTransport['method'], path: string, description: string, input:S,
    inspect:(db:Executor, actor:Actor, input:z.output<S>)=>Promise<unknown>, run:(tx:StaffOperationTransaction,actor:Actor,input:z.output<S>)=>Promise<unknown>) {
    operations.register(defineStaffProtected({...policy,id,description,input,transports:[{method,path}],version:'1',effects:[description],
      preview:async(actor,input,tx)=>{const before=await inspect(tx??db,actor,input); const details={before,requested:input};
        return {summary:description,details,revision:fingerprint(details)};},
      execute:(actor,input,tx)=>run(tx,actor,input)}));
  }
  const presetState = async (db:Executor, actor:Pick<Actor,'organizationId'>,input:{id:string})=>{
    const starter=STARTER_ALERT_PRESETS.find(p=>starterHandle(actor.organizationId,p)===input.id);
    const [row]=await db.select().from(productionAlertPresets).where(and(eq(productionAlertPresets.organizationId,actor.organizationId),starter ? eq(productionAlertPresets.name,starter.name) : eq(productionAlertPresets.id,input.id))).limit(1);
    if(starter && !row) return virtualPreset(actor.organizationId,starter);
    if(starter && (row.metadataJson as {starterKey?:string}|null)?.starterKey!==starter.starterKey) throw new StaffOperationError(409,'Preset changed; refresh the preset list');
    if (!row) throw new StaffOperationError(404,'Production alert preset not found'); return row;
  };
  const materializePreset = async(tx:StaffOperationTransaction,actor:Actor,id:string)=>{
    const starter=STARTER_ALERT_PRESETS.find(p=>starterHandle(actor.organizationId,p)===id);
    if(starter) await ensureStarterAlertPresets(actor.organizationId,tx,[starter]);
    const row=await presetState(tx,actor,{id});
    if(row.id.startsWith('starter:')) throw new StaffOperationError(409,'Preset changed; refresh the preset list');
    return row;
  };
  const alertState = async (db:Executor, actor:Actor,input:{id:string})=>{
    const [row]=await db.select().from(productionAlerts).where(and(eq(productionAlerts.organizationId,actor.organizationId),eq(productionAlerts.id,input.id))).limit(1);
    if (!row) throw new StaffOperationError(404,'Production alert not found'); return row;
  };
  read('production.alert_presets.list',presetPath,'List production alert presets',alertPresetListInput,async({organizationId},{includeInactive})=>{
      const rows = await db
        .select()
        .from(productionAlertPresets)
        .where(eq(productionAlertPresets.organizationId, organizationId))
        .orderBy(asc(productionAlertPresets.sortOrder), asc(productionAlertPresets.name));

      const names=new Set(rows.map(row=>row.name)); // Archived or customized rows shadow defaults, too.
      const presets=rows.filter(row=>includeInactive || row.isActive).map(serializePreset);
      const missing=STARTER_ALERT_PRESETS.filter(p=>!names.has(p.name));
      if(!missing.length) return presets;
      return presets.concat(missing.map(p=>serializePreset(virtualPreset(organizationId,p))))
        .sort((a,b)=>a.sortOrder-b.sortOrder || a.name.localeCompare(b.name));
  },mcpPage(alertPresetListInput,data=>(data as ReturnType<typeof serializePreset>[])
    .map(({id,name,alertType,severity,isActive,sortOrder})=>({id,name,alertType,severity,isActive,sortOrder}))));
  write('production.alert_presets.seed','POST',presetPath+'/seed','Insert missing starter alert presets without overwriting existing presets',z.object({}).strict(),
    async(db,{organizationId})=>{const existing=await db.select({name:productionAlertPresets.name}).from(productionAlertPresets).where(eq(productionAlertPresets.organizationId,organizationId));
      return {missing:STARTER_ALERT_PRESETS.filter(p=>!existing.some(r=>r.name===p.name))};},
    async(db,{organizationId})=>{await ensureStarterAlertPresets(organizationId,db); return {seeded:true};});
  function rejectStarterName(name:string|undefined,previous?:string) {
    if(name!==previous && STARTER_ALERT_PRESETS.some(p=>p.name===name)) throw new StaffOperationError(409,'A preset with that name already exists');
  }
  write('production.alert_presets.create','POST',presetPath,'Create a production alert preset and record its audit',productionAlertPresetPayloadSchema,
    async(db,{organizationId},{name})=>{const [row]=await db.select({id:productionAlertPresets.id}).from(productionAlertPresets).where(and(eq(productionAlertPresets.organizationId,organizationId),eq(productionAlertPresets.name,name))).limit(1);
      rejectStarterName(name); if(row) throw new StaffOperationError(409,'A preset with that name already exists'); return null;}, async(db,actor,payload)=>{
      const {organizationId,userId}=actor;
      rejectStarterName(payload.name);
      const [preset] = await db
        .insert(productionAlertPresets)
        .values({
          organizationId,
          name: payload.name,
          title: payload.title,
          message: payload.message ?? payload.notes ?? null,
          alertType: payload.alertType,
          severity: payload.severity,
          visibleStations: payload.visibleStations,
          isActive: payload.isActive ?? true,
          sortOrder: payload.sortOrder ?? 100,
          createdByUserId: userId,
          metadataJson: payload.metadata ?? null,
        })
        .returning();

      await writePresetAudit(db,{
        organizationId,
        userId,
        userName: actor.displayName ?? actor.email ?? null, actor,
        actionType: "production_alert_preset.created",
        preset,
        description: `Created production alert preset: ${preset.name}`,
      });

      return serializePreset(preset);
  });

  write('production.alert_presets.update','PATCH',presetPath+'/:id','Update a production alert preset and record its audit',productionAlertPresetPatchSchema,async(db,actor,payload)=>{
      const existing=await presetState(db,actor,payload); rejectStarterName(payload.name,existing.name); return existing;
    },async(db,actor,payload)=>{
      const {organizationId}=actor, existing=await materializePreset(db,actor,payload.id), id=existing.id;
      rejectStarterName(payload.name,existing.name);
      const now = new Date();
      const [updated] = await db
        .update(productionAlertPresets)
        .set({
          name: payload.name ?? existing.name,
          title: payload.title ?? existing.title,
          message: payload.message ?? payload.notes ?? existing.message,
          alertType: payload.alertType ?? existing.alertType,
          severity: payload.severity ?? existing.severity,
          visibleStations: payload.visibleStations ?? existing.visibleStations,
          isActive: payload.isActive ?? existing.isActive,
          sortOrder: payload.sortOrder ?? existing.sortOrder,
          metadataJson: payload.metadata ?? existing.metadataJson,
          updatedAt: now,
        })
        .where(and(eq(productionAlertPresets.organizationId, organizationId), eq(productionAlertPresets.id, id)))
        .returning();

      await writePresetAudit(db,{
        organizationId,
        userId: actor.userId, userName: actor.displayName ?? actor.email ?? null, actor,
        actionType: "production_alert_preset.updated",
        preset: updated,
        description: `Updated production alert preset: ${updated.name}`,
        oldValues: serializePreset(existing),
        newValues: serializePreset(updated),
      });

      return serializePreset(updated);
  });

  write('production.alert_presets.archive','PATCH',presetPath+'/:id/archive','Archive a production alert preset and record its audit',z.object({id}).strict(),presetState,async(db,actor,input)=>{
      const {organizationId}=actor, existing=await materializePreset(db,actor,input.id),id=existing.id;

      const [updated] = await db
        .update(productionAlertPresets)
        .set({ isActive: false, updatedAt: new Date() })
        .where(and(eq(productionAlertPresets.organizationId, organizationId), eq(productionAlertPresets.id, id)))
        .returning();

      await writePresetAudit(db,{
        organizationId,
        userId:actor.userId,userName:actor.displayName ?? actor.email ?? null,actor,
        actionType: "production_alert_preset.archived",
        preset: updated,
        description: `Archived production alert preset: ${updated.name}`,
        oldValues: serializePreset(existing),
        newValues: serializePreset(updated),
      });

      return serializePreset(updated);
  });

  read('production.alerts.list',alertPath,'List production alerts by order, line item, job, status or visible station',listProductionAlertQuerySchema,async({organizationId},input)=>{
      const productionJobId = input.productionJobId;
      const lineItemId = input.lineItemId ?? input.orderLineItemId;
      const conditions: any[] = [eq(productionAlerts.organizationId, organizationId)];

      if (input.status) {
        conditions.push(eq(productionAlerts.status, input.status));
      }

      if (productionJobId) {
        const scope = await resolveAlertScope(db,{ organizationId, productionJobId });
        if (scope.error) throw new StaffOperationError(404,scope.error);
        const scopeConditions: any[] = [
          eq(productionAlerts.productionJobId, productionJobId),
          eq(productionAlerts.orderId, scope.orderId),
        ];
        if (scope.orderLineItemId) {
          scopeConditions.push(eq(productionAlerts.orderLineItemId, scope.orderLineItemId));
        }
        conditions.push(or(...scopeConditions));
      } else if (lineItemId) {
        conditions.push(eq(productionAlerts.orderLineItemId, lineItemId));
      } else if (input.orderId) {
        conditions.push(eq(productionAlerts.orderId, input.orderId));
      }

      const rows = await db
        .select()
        .from(productionAlerts)
        .where(and(...conditions))
        .orderBy(desc(productionAlerts.createdAt));

      const alerts = rows
        .filter((row) => stationCanSeeAlert(row, input.station))
        .map((row) => serializeAlert(row));

      return alerts;
      },mcpPage(listProductionAlertQuerySchema,data=>(data as ReturnType<typeof serializeAlert>[])
        .map(({id,orderId,orderLineItemId,productionJobId,alertType,severity,status,createdAt,updatedAt,acknowledgedAt,resolvedAt})=>
          ({id,orderId,orderLineItemId,productionJobId,alertType,severity,status,createdAt,updatedAt,acknowledgedAt,resolvedAt}))
        .sort((a,b)=>(b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.id.localeCompare(b.id))));

  const createTarget=async(db:Executor,{organizationId}:Actor,payload:z.output<typeof createProductionAlertSchema>)=>{
      const scope = await resolveAlertScope(db,{
        organizationId,
        orderId: payload.orderId,
        lineItemId: payload.orderLineItemId ?? payload.lineItemId,
        productionJobId: payload.productionJobId,
      });
      if (scope.error) throw new StaffOperationError(400,scope.error);
      let presetMetadata: Record<string, unknown> = {};
      if (payload.presetId) {
        const preset = await presetState(db,{organizationId},{id:payload.presetId}).catch(error=>{
          if(error instanceof StaffOperationError && error.status===404) throw new StaffOperationError(400,error.message); throw error;
        });
        presetMetadata = {
          productionAlertPresetId: preset.id,
          productionAlertPresetName: preset.name,
        };
      }
      return {scope,presetMetadata};
  };
  write('production.alerts.create','POST',alertPath,'Create a production alert and record its audit',createProductionAlertSchema,createTarget,async(db,actor,payload)=>{
      const {organizationId,userId}=actor, {scope,presetMetadata}=await createTarget(db,actor,payload);
      if(payload.presetId?.startsWith('starter:')) presetMetadata.productionAlertPresetId=(await materializePreset(db,actor,payload.presetId)).id;
      const [alert] = await db
        .insert(productionAlerts)
        .values({
          organizationId,
          orderId: scope.orderId,
          orderLineItemId: scope.orderLineItemId ?? null,
          productionJobId: scope.productionJobId ?? null,
          title: payload.title,
          message: payload.message ?? payload.notes ?? null,
          alertType: payload.alertType,
          severity: payload.severity,
          visibleStations: payload.visibleStations,
          status: "active",
          createdByUserId: userId,
          metadataJson: {
            ...(payload.metadata ?? {}),
            ...presetMetadata,
          },
        })
        .returning();

      await writeAlertAudit(db,{
        organizationId,
        userId,
        userName: actor.displayName ?? actor.email ?? null, actor,
        actionType: "production_alert.created",
        alert,
        description: `Created production alert: ${alert.title}`,
      });

      return serializeAlert(alert);
  });

  const acknowledgeState=async(db:Executor,actor:Actor,input:{id:string})=>{
      const existing=await alertState(db,actor,input);
      if (existing.status === "resolved" || existing.status === "cancelled" || existing.status === "archived") {
        throw new StaffOperationError(409,`Cannot acknowledge ${existing.status} alert`);
      }

      return existing;
  };
  write('production.alerts.acknowledge','PATCH',alertPath+'/:id/acknowledge','Acknowledge a production alert, audit it and record a production event for a matching job',z.object({id,productionJobId:z.string().optional().nullable()}).strict(),acknowledgeState,async(db,actor,input)=>{
      const {id}=input,{organizationId,userId}=actor,existing=await acknowledgeState(db,actor,input);
      const now = new Date();
      const [updated] = await db
        .update(productionAlerts)
        .set({
          status: "acknowledged",
          acknowledgedByUserId: existing.acknowledgedByUserId ?? userId,
          acknowledgedAt: existing.acknowledgedAt ?? now,
          updatedAt: now,
        })
        .where(and(eq(productionAlerts.organizationId, organizationId), eq(productionAlerts.id, id)))
        .returning();

      const productionJobId = String(input.productionJobId || existing.productionJobId || "").trim();
      if (productionJobId) {
        const jobRows = await db
          .select({
            id: productionJobs.id,
            orderId: productionJobs.orderId,
            lineItemId: productionJobs.lineItemId,
          })
          .from(productionJobs)
          .where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.id, productionJobId)))
          .limit(1);
        const job = jobRows[0];
        if (job) {
          await db.insert(productionEvents).values({
            organizationId,
            productionJobId: job.id,
            orderId: job.orderId,
            orderLineItemId: job.lineItemId ?? existing.orderLineItemId ?? null,
            actorUserId: userId,
            type: "production_alert_acknowledged",
            payload: {
              alertId: existing.id,
              title: existing.title,
              severity: existing.severity,
              alertType: existing.alertType,
            },
          });
        }
      }

      await writeAlertAudit(db,{
        organizationId,
        userId,
        userName: actor.displayName ?? actor.email ?? null, actor,
        actionType: "production_alert.acknowledged",
        alert: updated,
        description: `Acknowledged production alert: ${updated.title}`,
        oldValues: serializeAlert(existing),
        newValues: serializeAlert(updated),
      });

      return serializeAlert(updated);
  });

  write('production.alerts.resolve','PATCH',alertPath+'/:id/resolve','Resolve a production alert and record its audit',z.object({id}).strict(),alertState,async(db,actor,{id})=>{
      const {organizationId,userId}=actor,existing=await alertState(db,actor,{id});
      const now = new Date();
      const [updated] = await db
        .update(productionAlerts)
        .set({
          status: "resolved",
          resolvedByUserId: userId,
          resolvedAt: now,
          updatedAt: now,
        })
        .where(and(eq(productionAlerts.organizationId, organizationId), eq(productionAlerts.id, id)))
        .returning();

      await writeAlertAudit(db,{
        organizationId,
        userId,
        userName: actor.displayName ?? actor.email ?? null, actor,
        actionType: "production_alert.resolved",
        alert: updated,
        description: `Resolved production alert: ${updated.title}`,
        oldValues: serializeAlert(existing),
        newValues: serializeAlert(updated),
      });

      return serializeAlert(updated);
  });

  const handle=(operation:string,status=200):import('express').RequestHandler=>async(req,res)=>{
    try {
      if(!assertInternalUser(req,res)) return;
      const actor={...staffActorFromRequest(req),displayName:getUserName(req.user)};
      const input=req.method==='GET' ? (operation==='production.alert_presets.list' ? {includeInactive:String(req.query.includeInactive).toLowerCase()==='true'} : req.query) : {...req.body,...req.params};
      const data=req.method==='GET' ? await operations.read(operation,actor,input) : await db.transaction(tx=>operations.execute(operation,actor,input,tx));
      res.status(status).json({success:true,data});
    } catch(error){
      if(error instanceof StaffOperationError) return res.status(error.status).json({success:false,error:error.message});
      if(String(error).includes('production_alert_presets_org_name_uidx')) return res.status(409).json({success:false,error:'A preset with that name already exists'});
      console.error(operation,error); res.status(500).json({success:false,error:'Production alert operation failed'});
    }
  };
  app.get('/api/production-alert-presets',isAuthenticated,tenantContext,handle('production.alert_presets.list'));
  app.post('/api/production-alert-presets/seed',isAuthenticated,tenantContext,handle('production.alert_presets.seed'));
  app.post('/api/production-alert-presets',isAuthenticated,tenantContext,handle('production.alert_presets.create',201));
  app.patch('/api/production-alert-presets/:id',isAuthenticated,tenantContext,handle('production.alert_presets.update'));
  app.patch('/api/production-alert-presets/:id/archive',isAuthenticated,tenantContext,handle('production.alert_presets.archive'));
  app.get('/api/production-alerts',isAuthenticated,tenantContext,handle('production.alerts.list'));
  app.post('/api/production-alerts',isAuthenticated,tenantContext,handle('production.alerts.create',201));
  app.patch('/api/production-alerts/:id/acknowledge',isAuthenticated,tenantContext,handle('production.alerts.acknowledge'));
  app.patch('/api/production-alerts/:id/resolve',isAuthenticated,tenantContext,handle('production.alerts.resolve'));
}
