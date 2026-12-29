import type { Express } from "express";
import { and, desc, eq, ilike, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { boundedStaffDocument } from '../operations/boundedStaffDocument';
import { defineStaffProtected, defineStaffRead, staffOperationsFor, staffActorFromRequest, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { fingerprint } from '../operations/readEvidence';
import { pbv2OptionGroupTemplates } from "@shared/schema";
import {
  cloneTemplateIntoTree,
  extractOptionGroupTemplateTree,
  validateOptionGroupTemplateTree,
  type OptionGroupTemplateValidationError,
} from "@shared/pbv2/optionGroupTemplates";
import { sanitizePbv2PricingMatrix } from "@shared/pbv2/pricingMatrixSanitizer";

type RouteDeps = {
  isAuthenticated: any;
  tenantContext: any;
  isAdmin: any;
};

const document = boundedStaffDocument(z.record(z.unknown()));
const metadataSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  category: z.string().min(1).max(120).optional(),
  slug: z.string().min(1).max(180).optional(),
  description: z.string().max(2000).nullable().optional(),
  tags: z.array(z.string()).optional(),
  difficultyLevel: z.string().max(80).nullable().optional(),
  recommendedProductTypes: z.array(z.string()).optional(),
  recommendedIndustries: z.array(z.string()).optional(),
  recommendedPairings: z.array(z.string()).optional(),
  compatibilityMetadata: document.optional(),
  workflowMetadata: document.optional(),
  pricingMetadata: document.optional(),
  intentMetadata: document.optional(),
  previewConfig: document.optional(),
}).strict();

const fromGroupSchema = metadataSchema.extend({
  treeJson: document,
  groupId: z.string().min(1),
  name: z.string().min(1).max(160),
  category: z.string().min(1).max(120),
});

const patchSchema = metadataSchema.extend({
  templateTree: document.optional(),
});

const cloneSchema = z.object({
  currentTreeJson: document.default({}),
  importInstanceId: z.string().min(1).max(120).optional(),
}).strict();

function success(res: any, data: unknown, message?: string, status = 200) {
  return res.status(status).json({ success: true, data, message });
}

function failure(res: any, status: number, message: string, errors?: unknown) {
  return res.status(status).json({ success: false, message, errors });
}


function slugify(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 180) || "template";
}

function arrayOrEmpty(value: string[] | undefined): string[] {
  return Array.isArray(value) ? value.map((entry) => entry.trim()).filter(Boolean) : [];
}

function metadataToInsert(parsed: z.infer<typeof metadataSchema>) {
  return {
    ...(parsed.name !== undefined ? { name: parsed.name } : {}),
    ...(parsed.category !== undefined ? { category: parsed.category } : {}),
    ...(parsed.slug !== undefined ? { slug: slugify(parsed.slug) } : {}),
    ...(parsed.description !== undefined ? { description: parsed.description } : {}),
    ...(parsed.tags !== undefined ? { tags: arrayOrEmpty(parsed.tags) } : {}),
    ...(parsed.difficultyLevel !== undefined ? { difficultyLevel: parsed.difficultyLevel } : {}),
    ...(parsed.recommendedProductTypes !== undefined ? { recommendedProductTypes: arrayOrEmpty(parsed.recommendedProductTypes) } : {}),
    ...(parsed.recommendedIndustries !== undefined ? { recommendedIndustries: arrayOrEmpty(parsed.recommendedIndustries) } : {}),
    ...(parsed.recommendedPairings !== undefined ? { recommendedPairings: arrayOrEmpty(parsed.recommendedPairings) } : {}),
    ...(parsed.compatibilityMetadata !== undefined ? { compatibilityMetadata: parsed.compatibilityMetadata } : {}),
    ...(parsed.workflowMetadata !== undefined ? { workflowMetadata: parsed.workflowMetadata } : {}),
    ...(parsed.pricingMetadata !== undefined ? { pricingMetadata: parsed.pricingMetadata } : {}),
    ...(parsed.intentMetadata !== undefined ? { intentMetadata: parsed.intentMetadata } : {}),
    ...(parsed.previewConfig !== undefined ? { previewConfig: parsed.previewConfig } : {}),
  };
}

async function getAccessibleTemplate(id: string, organizationId: string, executor: typeof db | StaffOperationTransaction = db) {
  const rows = await executor
    .select()
    .from(pbv2OptionGroupTemplates)
    .where(
      and(
        eq(pbv2OptionGroupTemplates.id, id),
        or(
          eq(pbv2OptionGroupTemplates.isSystemTemplate, true),
          and(
            eq(pbv2OptionGroupTemplates.isSystemTemplate, false),
            eq(pbv2OptionGroupTemplates.organizationId, organizationId),
          ),
        ),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function makeUniqueOrgSlug(executor: typeof db | StaffOperationTransaction,organizationId: string, baseSlug: string, ignoreId?: string): Promise<string> {
  let slug = slugify(baseSlug);
  let attempt = 2;
  while (true) {
    const rows = await executor
      .select({ id: pbv2OptionGroupTemplates.id })
      .from(pbv2OptionGroupTemplates)
      .where(
        and(
          eq(pbv2OptionGroupTemplates.organizationId, organizationId),
          eq(pbv2OptionGroupTemplates.isSystemTemplate, false),
          eq(pbv2OptionGroupTemplates.slug, slug),
        ),
      )
      .limit(1);
    if (!rows[0] || rows[0].id === ignoreId) return slug;
    slug = `${slugify(baseSlug)}-${attempt++}`;
  }
}

class TreeError extends StaffOperationError {
  constructor(readonly errors:OptionGroupTemplateValidationError[]) {super(422,'Template tree is not self-contained.');}
}

export function registerPbv2OptionGroupTemplateRoutes(app: Express, { isAuthenticated, tenantContext, isAdmin }: RouteDeps) {
  const registry=staffOperationsFor(app), path='/api/pbv2/option-group-templates';
  const staff={available:()=>true,authorize:()=>{}}, target=z.object({id:z.string().min(1)}).strict();
  const filters=z.object({scope:z.string().optional(),category:z.string().trim().optional(),q:z.string().trim().optional()}).strict();
  async function listTemplates({organizationId}:StaffOperationActor,{scope,category,q}:z.infer<typeof filters>) {

      const conditions: any[] = [eq(pbv2OptionGroupTemplates.state, "active")];
      if (scope === "system") {
        conditions.push(eq(pbv2OptionGroupTemplates.isSystemTemplate, true));
      } else if (scope === "organization") {
        conditions.push(
          and(
            eq(pbv2OptionGroupTemplates.isSystemTemplate, false),
            eq(pbv2OptionGroupTemplates.organizationId, organizationId),
          ),
        );
      } else {
        conditions.push(
          or(
            eq(pbv2OptionGroupTemplates.isSystemTemplate, true),
            and(
              eq(pbv2OptionGroupTemplates.isSystemTemplate, false),
              eq(pbv2OptionGroupTemplates.organizationId, organizationId),
            ),
          ),
        );
      }
      if (category) conditions.push(eq(pbv2OptionGroupTemplates.category, category));
      if (q) {
        const pattern = `%${q}%`;
        conditions.push(or(
          ilike(pbv2OptionGroupTemplates.name, pattern),
          ilike(pbv2OptionGroupTemplates.slug, pattern),
          ilike(pbv2OptionGroupTemplates.category, pattern),
          ilike(pbv2OptionGroupTemplates.description, pattern),
        ));
      }

      const templates = await db
        .select()
        .from(pbv2OptionGroupTemplates)
        .where(and(...conditions))
        .orderBy(desc(pbv2OptionGroupTemplates.isSystemTemplate), pbv2OptionGroupTemplates.category, pbv2OptionGroupTemplates.name);

      return {templates};
  }
  const list=defineStaffRead({...staff,id:'pbv2.option_templates.list', mcpRead: true,description:'Find active reusable option group templates by scope, category or search.',transports:[{method:'GET',path}],
    input:filters,read:listTemplates,choices:()=>({scope:['all','system','organization']})
  });

  const choices=async(a:StaffOperationActor)=>({templates:(await listTemplates(a,{})).templates.map(({id,name,isSystemTemplate,category})=>({id,name,isSystemTemplate,category}))});
  async function activeTemplate(a:StaffOperationActor,{id}:z.infer<typeof target>){
    const template=await getAccessibleTemplate(id,a.organizationId);
    if(!template || template.state!=='active') throw new StaffOperationError(404,'Template not found.');
    return {template};
  }
  const detail=defineStaffRead({...staff,id:'pbv2.option_templates.get', mcpRead: true,description:'Inspect an active system or organization option group template.',input:target,choices,transports:[{method:'GET',path:path+'/:id'}],read:activeTemplate});
  const admin={available:(a:StaffOperationActor)=>['admin','owner'].includes(a.organizationRole??''),authorize:()=>{},version:'1',choices:async(a:StaffOperationActor)=>({templates:(await choices(a)).templates.filter(t=>!t.isSystemTemplate)})};
  async function mutable(a:StaffOperationActor,id:string,archive:boolean,tx?:StaffOperationTransaction){
    const template=await getAccessibleTemplate(id,a.organizationId,tx);
    if(!template) throw new StaffOperationError(404,'Template not found.');
    if(template.isSystemTemplate) throw new StaffOperationError(403,archive?'System templates cannot be archived by organization users.':'System templates are read-only.');
    return template;
  }

  async function prepareCreation(executor:typeof db|StaffOperationTransaction,{organizationId,userId}:StaffOperationActor,data:z.infer<typeof fromGroupSchema>){
      const parsed={data};
      const extraction = extractOptionGroupTemplateTree(parsed.data.treeJson, parsed.data.groupId);
      if (!extraction.ok) throw new TreeError(extraction.errors);

      const validation = validateOptionGroupTemplateTree(extraction.templateTree);
      if (!validation.ok) throw new TreeError(validation.errors);

      const slug = await makeUniqueOrgSlug(executor,organizationId, parsed.data.slug ?? parsed.data.name);
      const previewConfig = {
        ...(parsed.data.previewConfig ?? {}),
        ...(parsed.data.previewConfig?.usedFor ? {} : { usedFor: parsed.data.description ?? `Reusable ${parsed.data.name} option group.` }),
      };

      return {
          organizationId,
          isSystemTemplate: false,
          state: "active" as const,
          name: parsed.data.name,
          category: parsed.data.category,
          slug,
          description: parsed.data.description ?? null,
          tags: arrayOrEmpty(parsed.data.tags),
          difficultyLevel: parsed.data.difficultyLevel ?? null,
          recommendedProductTypes: arrayOrEmpty(parsed.data.recommendedProductTypes),
          recommendedIndustries: arrayOrEmpty(parsed.data.recommendedIndustries),
          recommendedPairings: arrayOrEmpty(parsed.data.recommendedPairings),
          compatibilityMetadata: parsed.data.compatibilityMetadata ?? {},
          workflowMetadata: parsed.data.workflowMetadata ?? {},
          pricingMetadata: parsed.data.pricingMetadata ?? {},
          intentMetadata: parsed.data.intentMetadata ?? {},
          previewConfig,
          templateTree: validation.templateTree,
          createdBy:userId,
      };
  }
  const create=defineStaffProtected({...admin,id:'pbv2.option_templates.create',description:'Save a reusable organization template from a self-contained group.',transports:[{method:'POST',path:path+'/from-group'}],input:fromGroupSchema,effects:['Create organization template'],
    async preview(a,i,tx){const after=await prepareCreation(tx??db,a,i);return {summary:`Save option group template ${after.name}`,details:{after},revision:fingerprint(after)};},
    async execute(a,i,tx){const [template]=await tx.insert(pbv2OptionGroupTemplates).values(await prepareCreation(tx,a,i)).returning();return {template};}
  });

  async function prepareUpdate(a:StaffOperationActor,id:string,data:z.infer<typeof patchSchema>,tx?:StaffOperationTransaction){
      const parsed={data}, organizationId=a.organizationId;
      const template=await mutable(a,id,false,tx);

      let templateTree = parsed.data.templateTree;
      if (templateTree) {
        const validation = validateOptionGroupTemplateTree(templateTree);
        if (!validation.ok) throw new TreeError(validation.errors);
        templateTree = validation.templateTree;
      }

      const updates: any = {
        ...metadataToInsert(parsed.data),
        ...(templateTree ? { templateTree } : {}),
      };
      if (updates.slug) {
        updates.slug = await makeUniqueOrgSlug(tx??db,organizationId, updates.slug, template.id);
      }

      return {template,updates};
  }
  const update=defineStaffProtected({...admin,id:'pbv2.option_templates.update',description:'Edit an organization option group template.',input:target.extend({patch:patchSchema}),transports:[{method:'PATCH',path:path+'/:id'}],effects:['Update organization template'],
    async preview(a,{id,patch},tx){const {template,updates}=await prepareUpdate(a,id,patch,tx);return {summary:`Edit option group template ${template.name}`,details:{id,updates},revision:fingerprint({template,updates})};},
    async execute(a,{id,patch},tx){const {template,updates}=await prepareUpdate(a,id,patch,tx), organizationId=a.organizationId;
      const updated = await tx
        .update(pbv2OptionGroupTemplates)
        .set({...updates,updatedAt:new Date()})
        .where(
          and(
            eq(pbv2OptionGroupTemplates.id, template.id),
            eq(pbv2OptionGroupTemplates.organizationId, organizationId),
            eq(pbv2OptionGroupTemplates.isSystemTemplate, false),
          ),
        )
        .returning();

      return {template:updated[0]};
    }});

  const archive=defineStaffProtected({...admin,id:'pbv2.option_templates.archive',description:'Archive an organization option group template.',input:target,transports:[{method:'POST',path:path+'/:id/archive'}],effects:['Archive organization template'],
    async preview(a,{id},tx){const template=await mutable(a,id,true,tx);return {summary:`Archive option group template ${template.name}`,details:{id,name:template.name,state:template.state},revision:fingerprint(template)};},
    async execute(a,{id},tx){const organizationId=a.organizationId,template=await mutable(a,id,true,tx);
      const archived = await tx
        .update(pbv2OptionGroupTemplates)
        .set({ state: "archived", archivedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(pbv2OptionGroupTemplates.id, template.id),
            eq(pbv2OptionGroupTemplates.organizationId, organizationId),
            eq(pbv2OptionGroupTemplates.isSystemTemplate, false),
          ),
        )
        .returning();

      return {template:archived[0]};
    }});

  const clone=defineStaffRead({...staff,id:'pbv2.option_templates.clone_preview',description:'Clone a template into a draft tree preview without saving anything.',choices,input:target.extend({draft:cloneSchema}),transports:[{method:'POST',path:path+'/:id/clone'}],async read(a,{id,draft}){
      const {template}=await activeTemplate(a,{id});

      const cloned = cloneTemplateIntoTree(draft.currentTreeJson, template.templateTree, {
        importInstanceId: draft.importInstanceId,
        sourceTemplateId: template.id,
      });
      if (!cloned.ok) throw new TreeError(cloned.errors);

      const sanitized = sanitizePbv2PricingMatrix(cloned.tree).tree;
      return {
        treeJson: sanitized,
        importedGroupId: cloned.importedGroupId,
        idMap: cloned.idMap,
        selectionKeyMap: cloned.selectionKeyMap,
      };
    }});
  for(const op of [list,detail,clone,create,update,archive]) {
    registry.register(op);
    const transport=op.transports[0];
    app[transport.method.toLowerCase() as 'post'|'get'|'patch'](transport.path,isAuthenticated,tenantContext,...(op.kind==='protected'?[isAdmin]:[]),async(req:any,res:any)=>{
      try {
        const actor=staffActorFromRequest(req), {id}=req.params;
        const raw=op===list?{scope:req.query.scope,category:req.query.category,q:req.query.q}:op===create?req.body:op===update?{id,patch:req.body}:op===clone?{id,draft:req.body}:{id};
        const parsed=op.input.safeParse(raw);
        if(!parsed.success) return failure(res,400,op===clone?'Invalid clone request.':op===update?'Invalid template update.':'Invalid template request.',parsed.error.flatten());
        const data=op.kind==='protected'?await db.transaction(tx=>registry.execute(op.id,actor,parsed.data,tx)):await registry.read(op.id,actor,parsed.data);
        return success(res,data,op===create?'Template saved.':op===update?'Template updated.':op===archive?'Template archived.':op===clone?'Template cloned into draft preview.':undefined,op===create?201:200);
      } catch(e){return failure(res,e instanceof StaffOperationError?e.status:500,e instanceof StaffOperationError?e.message:`Failed to ${op===list?'load option group templates':op===create?'save option group template':op===detail?'load option group template':op===update?'update option group template':op===archive?'archive option group template':'clone option group template'}.`,e instanceof TreeError?e.errors:undefined);}
    });
  }
}
