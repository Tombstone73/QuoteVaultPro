import { createHash, randomUUID } from "crypto";
import { lockWorkflowLines } from '../services/workflowMutationLock';
import type {StaffOperationActor,StaffOperationTransaction} from '../operations';
import { registerProductionConfigWrites } from '../operations/productionConfiguration';
import {registerProductionIntakeWrites,writeOrderSchedule,writeReviewedIntake} from '../operations/productionIntake';
import { defineStaffRead, defineStaffProtected, staffOperationsFor, staffActorFromRequest, StaffOperationError } from '../operations';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import type { Express } from "express";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { orderLineItems, orders, products, productionJobs } from "@shared/schema";
import { isUnprintedCoroplastOrderSnapshot } from "@shared/blankCoroplast";

import { db } from "../db";
import { recordOperationalRecovery, withOperationalEventScope } from '../services/operationalDependencyEvents';
import { getRequestOrganizationId } from "../tenantContext";
import { ensureProductionMapForOrg } from "../services/productionMapService";
import { canonicalProductionOperations } from "../services/canonicalProductionOperations";
import { assertProductionIntakeNotHeld, reviewedProductionIntakeInputSchema, reviewedProductionIntakePreviewSchema } from "../services/productionScheduling";
import { getInitialWorkflowState, transitionLineItemWorkflowState } from "../services/lineItemWorkflowService";
import { resolveInitialProductionRoute } from "../services/productionRoutingResolver";
import {
  getActiveProductionStationsForOrganization,
  getProductionConfigForOrganization,
  getProductionLineItemStatusRulesForOrganization,
  getProductionStationStepsForOrganization,
  normalizeProductionStepKey,
  normalizeProductionStepLabel,
  productionLineItemStatusRulesSchema,
  productionManagedStepTriggerSchema,
  reorderProductionStationSteps,
} from "./production.shared";

function getUserId(user: any): string | undefined {
  return user?.claims?.sub ?? user?.id;
}

export function registerProductionConfigRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdminOrOwner: any;
    assertInternalUser: (req: any, res: any) => boolean;
  },
): void {
  const { isAuthenticated, tenantContext, isAdminOrOwner, assertInternalUser } = middleware;
  const operations = staffOperationsFor(app);
  const empty=z.object({}).strict();
  const readAdmin=(actor:StaffOperationActor)=>hasAdminOrOwnerOperationalRole(actor.organizationRole ?? '');
  operations.register(defineStaffRead({id:'production.config.read', mcpRead: true,description:'View enabled production boards, finishing mode and machine options.',input:empty,available:()=>true,authorize:()=>{},transports:[{method:'GET',path:'/api/production/config'}],read:a=>getProductionConfigForOrganization(a.organizationId),projectForDispatch:(_a,data)=>z.object({enabledViews:z.array(z.string()),defaultView:z.string(),finishingMode:z.string(),printerOptionsByStation:z.record(z.array(z.string()))}).parse(data)}));
  operations.register(defineStaffRead({id:'production.steps.list', mcpRead: true,description:'Inspect station steps and configured trigger types, including computed defaults.',input:empty,available:readAdmin,authorize:()=>{},transports:[{method:'GET',path:'/api/production/steps'}],read:a=>getProductionStationStepsForOrganization(a.organizationId,false),projectForDispatch:(_a,data)=>z.record(z.array(z.object({key:z.string(),label:z.string(),sortOrder:z.number(),active:z.boolean(),triggers:z.array(z.object({type:z.string()}))}))).parse(data)}));
  operations.register(defineStaffRead({id:'production.line_rules.list', mcpRead: true,description:'Inspect line-item status routing rules.',input:empty,available:readAdmin,authorize:()=>{},transports:[{method:'GET',path:'/api/production/settings/line-item-statuses'}],read:a=>getProductionLineItemStatusRulesForOrganization(a.organizationId)}));
  registerProductionConfigWrites(operations);
  registerProductionIntakeWrites(operations);
  operations.register(defineStaffRead({ id:'production.intake.preview', description:'Preview routing, blockers and expected effects for explicitly selected order lines.',
    transports:[{method:'POST',path:'/api/orders/:orderId/production/intake/preview'}], input:reviewedProductionIntakeInputSchema.pick({orderId:true,lineItemIds:true}),
    available:()=>true, authorize:()=>{}, read:(actor,input)=>canonicalProductionOperations.previewIntakeLineItems({...input,organizationId:actor.organizationId,actorUserId:actor.userId}) }));
  operations.register(defineStaffProtected({ id:'production.configuration.repair', description:'Restore missing default production stations, steps and routing rules.',
    transports:[{method:'POST',path:'/api/production/repair'}], input:z.object({}).strict(), version:'1',
    effects:['Create missing defaults, reactivate inactive default stations or steps, retain existing routing rules, and record operational recovery when changed.'],
    available:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole ?? ''), authorize:()=>{},
    preview:async(actor,_input,tx)=>{
      const store=tx ?? db, lock=tx ? sql`for update` : sql``;
      const rules=await store.execute(sql`select settings #> '{preferences,production,lineItemStatuses}' as rules from organizations where id=${actor.organizationId} ${lock}`);
      if (!rules.rows.length) throw new StaffOperationError(404,'Organization not found');
      const stations=await store.execute(sql`select key,active from stations where organization_id=${actor.organizationId} order by key ${lock}`);
      const steps=await store.execute(sql`select station_key,key,active from production_station_steps where organization_id=${actor.organizationId} order by station_key,key ${lock}`);
      return {revision:createHash('sha256').update(JSON.stringify([rules.rows,stations.rows,steps.rows])).digest('hex'),summary:'Repair this organization’s default production map',details:{stations:stations.rows,steps:steps.rows}};
    }, execute:async(actor,_input,tx)=>{
      const result=await ensureProductionMapForOrg(actor.organizationId,tx);
      if(result.failed.length) throw Object.assign(new Error('Production map repair failed'),{report:result});
      if(result.createdStations.length || result.reactivatedStations.length || result.createdSteps.length || result.reactivatedSteps.length || result.createdRules.length) recordOperationalRecovery(actor.organizationId);
      return result;
    } }));
  operations.register(defineStaffRead({ id: 'production.stations.list', mcpRead: true, description: 'List active production stations in display order.', transports: [{ method: 'GET', path: '/api/production/stations' }], input: z.object({}).strict(), available: () => true, authorize: () => {}, read: actor => getActiveProductionStationsForOrganization(actor.organizationId) }));
  async function intakeLineState(organizationId:string,lineItemId:string,tx?:StaffOperationTransaction){
    const store=tx ?? db;
    if(tx)await lockWorkflowLines(tx,organizationId,[lineItemId]);
        const [lineItem] = await store
          .select({
            id: orderLineItems.id,
            orderId: orderLineItems.orderId,
            productTypeId: products.productTypeId,
            status: orderLineItems.status, workflowState:orderLineItems.workflowState, updatedAt:orderLineItems.updatedAt,
            requiresDesign: orderLineItems.requiresDesign,
            requiresProofApproval: orderLineItems.requiresProofApproval,
            requiresPrepress: orderLineItems.requiresPrepress,
            pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
          })
          .from(orderLineItems)
          .leftJoin(products, eq(orderLineItems.productId, products.id))
          .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
          .where(and(eq(orders.organizationId, organizationId), eq(orderLineItems.id, lineItemId)))
          .limit(1);

        if (!lineItem) throw new StaffOperationError(404,'Order line item not found');

        const resolvedRoute = await resolveInitialProductionRoute({ organizationId, executor:store, productTypeId: lineItem.productTypeId,
          lineItemRequiresDesignSnapshot: typeof lineItem.requiresDesign === "boolean" ? lineItem.requiresDesign : undefined,
          lineItemRequiresPrepressSnapshot: typeof lineItem.requiresPrepress === "boolean" ? lineItem.requiresPrepress : undefined,
          lineItemIsUnprintedCoroplast: isUnprintedCoroplastOrderSnapshot(lineItem.pbv2SnapshotJson) });
        const stationKey = String(resolvedRoute.stationKey ?? "").trim();
        const stepKey = String(resolvedRoute.stepKey ?? "").trim();

    return {lineItem,stationKey,stepKey,resolvedRoute};
  }
  operations.register(defineStaffProtected({id:'production.intake.from_line',version:'1',description:'Apply initial production intake to one order line.',effects:['Transition the line using its existing design, proof and Prepress requirements and establish its workflow owner if needed.'],input:z.object({lineItemId:z.string().min(1).max(128)}).strict(),transports:[{method:'POST',path:'/api/production/intake/from-line-item/:lineItemId'}],available:()=>true,authorize:()=>{},
    preview:async(actor,input,tx)=>{const {lineItem,stationKey,stepKey,resolvedRoute}=await intakeLineState(actor.organizationId,input.lineItemId,tx);if(lineItem.workflowState==='on_hold')throw new StaffOperationError(409,'Held lines require explicit resume');
      const targetState=getInitialWorkflowState({requiresDesign:Boolean(lineItem.requiresDesign),requiresPrepress:Boolean(lineItem.requiresPrepress),requiresProofApproval:Boolean(lineItem.requiresProofApproval)});
      return {summary:'Intake order line '+input.lineItemId,details:{stationKey,stepKey,targetState,workflowState:lineItem.workflowState},revision:createHash('sha256').update(JSON.stringify([lineItem.updatedAt,lineItem.workflowState,targetState,resolvedRoute])).digest('hex')};},
    execute:async(actor,input,tx)=>{const {organizationId,userId:actorUserId}=actor;const {lineItem,stationKey,stepKey,resolvedRoute}=await intakeLineState(organizationId,input.lineItemId,tx);
      if(!stationKey || !stepKey)return {success:true,data:null,warnings:['Routing resolver missing station/step; no job created.']};
          await assertProductionIntakeNotHeld(tx, organizationId, lineItem.id);
          const targetState = getInitialWorkflowState({ requiresDesign: Boolean(lineItem.requiresDesign),
            requiresPrepress: Boolean(lineItem.requiresPrepress), requiresProofApproval: Boolean(lineItem.requiresProofApproval) });
          const transition = await transitionLineItemWorkflowState(tx, { organizationId, lineItemId: lineItem.id, toState: targetState,
            actorUserId, metadata: { source: "production_intake", routingReason: resolvedRoute.reason,
              resolvedStationKey: stationKey, resolvedStepKey: stepKey } });
          if (!transition.activeOwnerJobId) return {success:true,data:null};
          const [out] = await tx
            .select({
              id: productionJobs.id,
              orderId: productionJobs.orderId,
              lineItemId: productionJobs.lineItemId,
              stationKey: productionJobs.stationKey,
              stepKey: productionJobs.stepKey,
              status: productionJobs.status,
            })
            .from(productionJobs)
            .where(and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.id, transition.activeOwnerJobId)))
            .limit(1);
          return {success:true,data:out};

    }}));
  const reorder = 'production.stationSteps.reorder';
  operations.register(defineStaffProtected({ id: reorder, description: 'Reorder all existing steps for a production station.',
    transports: [{ method: 'PUT', path: '/api/production/steps/:stationKey/reorder' }],
    input: z.object({ stationKey: z.string().trim().min(1).max(160), keys: z.array(z.string().min(1).max(160)).min(1).max(500) }).strict(),
    available: actor => hasAdminOrOwnerOperationalRole(actor.organizationRole ?? ''), authorize: () => {}, version: '1', effects: ['Changes the display order of all steps at the selected station.'],
    preview: async (actor, input, tx) => {
      const { rows } = await (tx ?? db).execute(sql`select key, label, sort_order from production_station_steps where organization_id = ${actor.organizationId} and station_key = ${input.stationKey} order by sort_order, created_at, label ${tx ? sql`for update` : sql``}`);
      const keys = input.keys.map(normalizeProductionStepKey);
      if (!rows.length || rows.length !== keys.length || new Set(keys).size !== keys.length || rows.some(r => !keys.includes(String(r.key)))) throw new StaffOperationError(400, 'Reorder payload does not match current station steps');
      return { revision: createHash('sha256').update(JSON.stringify(rows)).digest('hex'), summary: `Reorder steps at ${input.stationKey}`, details: { before: rows, after: keys } };
    },
    execute: async (actor, input, tx) => { await reorderProductionStationSteps({ organizationId: actor.organizationId, ...input }, tx); return { stationKey: input.stationKey, keys: input.keys.map(normalizeProductionStepKey) }; },
  }));

  app.get("/api/production/config", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
      const config = await operations.read('production.config.read',staffActorFromRequest(req),{});
      res.json({ success: true, data: config });
    } catch (error) {
      console.error("Error fetching production config:", error);
      res.status(500).json({ error: "Failed to fetch production config" });
    }
  });

  app.get("/api/production/stations", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const data = await operations.read('production.stations.list', staffActorFromRequest(req), {});

      res.json({ success: true, data });
    } catch (error) {
      console.error("Error fetching production stations:", error);
      res.status(500).json({ error: "Failed to fetch production stations" });
    }
  });

  app.post("/api/production/repair", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const report = await withOperationalEventScope(() => db.transaction(tx => operations.execute('production.configuration.repair',staffActorFromRequest(req),{},tx)), { origin: 'staff' });
      return res.json({ success: true, data: report });
    } catch (error) {
      console.error("Error repairing production map:", error);
      return res.status(500).json({ error: "Failed to repair production map", data: (error as any)?.report });
    }
  });

  app.get("/api/production/steps", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const stationSteps = await operations.read('production.steps.list',staffActorFromRequest(req),{});
      res.json({ success: true, data: stationSteps });
    } catch (error) {
      console.error("Error fetching production steps:", error);
      res.status(500).json({ error: "Failed to fetch production steps" });
    }
  });

  app.post("/api/production/steps", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

      const parsed = z
        .object({
          stationKey: z.string().min(1),
          key: z.string().optional().nullable(),
          label: z.string().min(1),
        })
        .safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Invalid step payload" });

      const stationKey = String(parsed.data.stationKey).trim();
      const label = normalizeProductionStepLabel(parsed.data.label);
      const key = normalizeProductionStepKey(parsed.data.key ?? label);
      if (!stationKey || !label || !key) return res.status(400).json({ error: "Invalid step payload" });

      await db.transaction(tx=>operations.execute('production.steps.create',staffActorFromRequest(req),{stationKey,key,label},tx));
      const stationSteps = await getProductionStationStepsForOrganization(organizationId);
      res.json({ success: true, data: stationSteps });
    } catch (error) {
      console.error("Error creating production step:", error);
      if(error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
      res.status(500).json({ error: "Failed to create production step" });
    }
  });

  app.patch(
    "/api/production/steps/:stationKey/:key",
    isAuthenticated,
    tenantContext,
    isAdminOrOwner,
    async (req: any, res) => {
      try {
        if (!assertInternalUser(req, res)) return;
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
        const stationKey = String(req.params.stationKey ?? "").trim();
        const key = normalizeProductionStepKey(req.params.key);
        if (!stationKey || !key) return res.status(400).json({ error: "Invalid step path" });

        const parsed = z
          .object({
            label: z.string().min(1).optional(),
            active: z.boolean().optional(),
            triggers: z.array(productionManagedStepTriggerSchema).optional(),
          })
          .refine(
            (value) =>
              typeof value.label !== "undefined" ||
              typeof value.active !== "undefined" ||
              typeof value.triggers !== "undefined",
            {
              message: "No step fields to update",
            },
          )
          .safeParse(req.body ?? {});

        if (!parsed.success) {
          return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid step payload" });
        }

        await db.transaction(tx=>operations.execute('production.steps.edit',staffActorFromRequest(req),{stationKey,key,...parsed.data},tx));

        const stationSteps = await getProductionStationStepsForOrganization(organizationId);
        res.json({ success: true, data: stationSteps });
      } catch (error) {
        console.error("Error updating production step:", error);
        if(error instanceof StaffOperationError) return res.status(error.status).json({error:error.message});
        res.status(500).json({ error: "Failed to update production step" });
      }
    },
  );

  app.put(
    "/api/production/steps/:stationKey/reorder",
    isAuthenticated,
    tenantContext,
    isAdminOrOwner,
    async (req: any, res) => {
      try {
        if (!assertInternalUser(req, res)) return;
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

        const stationKey = String(req.params.stationKey ?? "").trim();
        if (!stationKey) return res.status(400).json({ error: "Invalid station path" });

        const parsed = z
          .object({
            keys: z.array(z.string().min(1)).min(1),
          })
          .safeParse(req.body ?? {});

        if (!parsed.success) {
          return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid reorder payload" });
        }

        await db.transaction(tx => operations.execute(reorder, staffActorFromRequest(req), { stationKey, keys: parsed.data.keys }, tx));

        const stationSteps = await getProductionStationStepsForOrganization(organizationId);
        res.json({ success: true, data: stationSteps });
      } catch (error) {
        const message = String((error as any)?.message || "Failed to reorder production steps");
        if (error instanceof StaffOperationError) return res.status(error.status).json({ error: message });
        if (message.includes("Reorder payload")) {
          return res.status(400).json({ error: message });
        }
        console.error("Error reordering production steps:", error);
        res.status(500).json({ error: "Failed to reorder production steps" });
      }
    },
  );

  app.get(
    "/api/production/settings/line-item-statuses",
    isAuthenticated,
    tenantContext,
    isAdminOrOwner,
    async (req: any, res) => {
      try {
        if (!assertInternalUser(req, res)) return;
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

        const rules = await operations.read('production.line_rules.list',staffActorFromRequest(req),{});
        res.json({ success: true, data: rules });
      } catch (error) {
        console.error("Error fetching production line item status rules:", error);
        res.status(500).json({ error: "Failed to fetch production settings" });
      }
    },
  );

  app.put(
    "/api/production/settings/line-item-statuses",
    isAuthenticated,
    tenantContext,
    isAdminOrOwner,
    async (req: any, res) => {
      try {
        if (!assertInternalUser(req, res)) return;
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

        const parsed = productionLineItemStatusRulesSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: "Invalid rules" });

        const rules = parsed.data;
        await db.transaction(tx=>operations.execute('production.line_rules.edit',staffActorFromRequest(req),{rules},tx));
        const next = await getProductionLineItemStatusRulesForOrganization(organizationId);
        res.json({ success: true, data: next });
      } catch (error) {
        if(error instanceof StaffOperationError)return res.status(error.status).json({error:error.message});
        console.error("Error saving production line item status rules:", error);
        res.status(500).json({ error: "Failed to save production settings" });
      }
    },
  );

  app.post(
    "/api/production/intake/from-line-item/:lineItemId",
    isAuthenticated,
    tenantContext,
    async (req: any, res) => {
      try {
        if (!assertInternalUser(req, res)) return;
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId) return res.status(500).json({ error: "Missing organization context" });

        const lineItemId = String(req.params.lineItemId);

        const result=await withOperationalEventScope(()=>db.transaction(tx=>operations.execute('production.intake.from_line',staffActorFromRequest(req),{lineItemId},tx)),{origin:'staff'});
        res.json(result);
      } catch (error: any) {
        console.error("Error ingesting production job from line item:", error);
        res.status(error.status ?? error.statusCode ?? (error.code === "LINE_ITEM_ON_HOLD" ? 409 : 500)).json({ error: "Failed to intake production job", code: error.code });
      }
    },
  );

  app.post("/api/orders/:orderId/production/intake/preview", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const input = reviewedProductionIntakeInputSchema.parse({ organizationId: getRequestOrganizationId(req),
        actorUserId: getUserId(req.user), orderId: req.params.orderId,
        ...z.object({ lineItemIds: z.array(z.string()) }).strict().parse(req.body) });
      const data = await operations.read('production.intake.preview',staffActorFromRequest(req),{orderId:input.orderId,lineItemIds:input.lineItemIds});
      res.json({ success: true, data });
    } catch (error: any) {
      res.status(error instanceof z.ZodError ? 400 : error.statusCode ?? 500).json({ success: false,
        error: error instanceof z.ZodError ? "Invalid explicit intake selection" : "Unable to preview production intake", code: error.code });
    }
  });

  app.post("/api/orders/:orderId/production/intake/execute", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if (!assertInternalUser(req, res)) return;
      const { reviewed } = z.object({ reviewed: reviewedProductionIntakePreviewSchema }).strict().parse(req.body);
      const input = reviewedProductionIntakeInputSchema.parse({ ...reviewed.input, organizationId: getRequestOrganizationId(req),
        actorUserId: getUserId(req.user), orderId: req.params.orderId });
      const result = await writeReviewedIntake(staffActorFromRequest(req),reviewed,input.orderId);
      res.json(result);
    } catch (error: any) {
      res.status(error instanceof z.ZodError ? 400 : error.statusCode ?? 500).json({ success: false,
        error: error instanceof z.ZodError ? "Invalid reviewed intake" : "Unable to execute production intake", code: error.code });
    }
  });

  app.post(
    "/api/orders/:orderId/production/schedule",
    isAuthenticated,
    tenantContext,
    async (req: any, res) => {
      const traceId = randomUUID();
      try {
        if (!assertInternalUser(req, res)) return;
        const organizationId = getRequestOrganizationId(req);
        if (!organizationId) return res.status(500).json({ error: "Missing organization context" });
        const actorUserId = getUserId(req.user);
        if (!actorUserId) return res.status(401).json({ error: "User ID not found" });

        const orderId = String(req.params.orderId);
        const lineItemIds = Array.isArray(req.body.lineItemIds)
          ? req.body.lineItemIds.filter((id: any) => typeof id === "string" && id.length > 0)
          : undefined;

        if (Array.isArray(req.body.lineItemIds) && lineItemIds && lineItemIds.length === 0) {
          return res.status(400).json({
            success: false,
            message: "No line items to schedule",
            traceId,
          });
        }

        res.json(await writeOrderSchedule(staffActorFromRequest(req),{orderId,lineItemIds},traceId));
      } catch (error: any) {
        const formatError = (input: any) => {
          if (!input || typeof input !== "object") return null;
          return {
            code: input.code,
            constraint: input.constraint,
            table: input.table,
            detail: input.detail,
            message: input.message,
          };
        };

        console.error("Error scheduling line items for production:", {
          traceId,
          error: formatError(error),
          cause: formatError(error?.cause),
        });
        res.status(500).json({
          success: false,
          error: "Scheduling failed",
          traceId,
        });
      }
    },
  );
}
