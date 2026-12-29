import { createHash } from 'node:crypto';
import { z } from 'zod';
import { auditLogs, type UpdatePricingFormula, type FormulaTemplate } from '@shared/schema';
import { SharedRepository } from '../storage/shared.repo';
import { mcpPage } from '../services/mcp/readPage';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';

const admin = (actor: StaffOperationActor) => ['owner', 'admin'].includes(actor.organizationRole ?? '');
const staff = () => true;
const authorize = () => {}; // The repository scopes every target and linked product to the actor's organization.
const empty = z.object({}).strict();
const target = z.object({id:z.string().min(1).max(255)}).strict();
const get = (path:string) => [{method:'GET' as const,path}];
const formulas = '/api/pricing-formulas', templates = '/api/formula-templates';
function found<T>(row:T | undefined | null, kind:string): T {
  if (!row) throw new StaffOperationError(404, `${kind} not found`);
  return row;
}

function templateMetadata({ id, name, category, isActive }: FormulaTemplate) {
  return { id, name, category, isActive };
}

export const pricingReads = [
  defineStaffRead({id:'pricing.list_formulas', description:'List active pricing formulas with their current calculator configurations.',transports:get(formulas),available:staff,authorize,input:empty,read:a=>new SharedRepository().getPricingFormulas(a.organizationId)}),
  defineStaffRead({id:'pricing.inspect_formula',description:'Inspect a stored pricing formula without evaluating it.',transports:get(`${formulas}/:id`),available:staff,authorize,input:target,read:async(a,v)=>found(await new SharedRepository().getPricingFormulaById(a.organizationId,v.id),'Pricing formula')}),
  defineStaffRead({id:'pricing.formula_products', mcpRead: true,description:'Inspect the pricing formula and products linked by formula ID.',transports:get(`${formulas}/:id/products`),available:staff,authorize,input:target,read:async(a,v)=>found(await new SharedRepository().getPricingFormulaWithProducts(a.organizationId,v.id),'Pricing formula')}),
  defineStaffRead({id:'pricing.list_rules', mcpRead: true,description:'List the current organization pricing rules and stored values.',transports:get('/api/pricing-rules'),available:staff,authorize,input:empty,read:a=>new SharedRepository().getAllPricingRules(a.organizationId)}),
  defineStaffRead({id:'pricing.list_templates',description:'List active formula templates.',transports:get(templates),available:admin,authorize,input:empty,read:a=>new SharedRepository().getAllFormulaTemplates(a.organizationId),
    mcpRead:mcpPage(empty,data=>(data as FormulaTemplate[]).map(templateMetadata).sort((a,b)=>
      (a.category ?? '').localeCompare(b.category ?? '') || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))),
  }),
  defineStaffRead({id:'pricing.inspect_template',description:'Inspect a stored formula template.',transports:get(`${templates}/:id`),available:admin,authorize,input:target,read:async(a,v)=>found(await new SharedRepository().getFormulaTemplateById(a.organizationId,v.id),'Formula template'),
    mcpRead:{project(data) {
      const template = data as FormulaTemplate;
      const formula = template.formula.length <= 8000 ? template.formula : null;
      return { ...templateMetadata(template), formula, formulaOmittedForLength: formula === null };
    }},
  }),
  defineStaffRead({id:'pricing.template_products', mcpRead: true,description:'List active products using the same expression as this template.',transports:get(`${templates}/:id/products`),available:admin,authorize,input:target,read:(a,v)=>new SharedRepository().getProductsByFormulaTemplate(a.organizationId,v.id)}),
];

const metadata = {name:z.string().min(1).max(255).optional(),description:z.string().max(16000).nullable().optional(),isActive:z.boolean().optional()};
const nonempty = (patch:object) => Object.keys(patch).length > 0;
const formulaPatch = z.object({...metadata,code:z.string().max(100).nullable().optional()}).strict().refine(nonempty);
const templatePatch = z.object({...metadata,category:z.string().max(100).nullable().optional()}).strict().refine(nonempty);
type Kind = 'formula' | 'template';
type LibraryPatch = UpdatePricingFormula | Partial<Pick<FormulaTemplate,'formula'|'category'|'name'|'description'|'isActive'>>;
async function state(kind:Kind, org:string, id:string, repo:SharedRepository) {
  if (kind === 'formula') {
    const data = found(await repo.getPricingFormulaWithProducts(org,id),'Pricing formula');
    return {before:data.formula, products:data.products};
  }
  const before = found(await repo.getFormulaTemplateById(org,id),'Formula template');
  return {before, products:await repo.getProductsByFormulaTemplate(org,id)};
}

// The native expression editor and reviewed metadata workflow use the same tenant-scoped writer.
export async function writePricingLibrary(tx:StaffOperationTransaction, actor:StaffOperationActor, kind:Kind, id:string, patch:LibraryPatch | null) {
  const repo = new SharedRepository(tx), org = actor.organizationId;
  const before = found(kind === 'formula' ? await repo.getPricingFormulaById(org,id) : await repo.getFormulaTemplateById(org,id), 'Pricing library record');
  const after = patch ? (kind === 'formula' ? await repo.updatePricingFormula(org,id,patch) : await repo.updateFormulaTemplate(org,id,patch)) : null;
  if (!patch) {
    if (kind === 'formula') await repo.deletePricingFormula(org,id);
    else await repo.deleteFormulaTemplate(org,id);
  }
  await tx.insert(auditLogs).values({organizationId:org,userId:actor.userId,entityType:`pricing_${kind}`,entityId:id,actionType:patch?'UPDATE':'DELETE',description:patch?`Updated pricing ${kind}`:kind==='formula'?'Deactivated pricing formula':'Deleted formula template',oldValues:before,newValues:after ?? (kind==='formula'?{isActive:false}:null)});
  return after ?? {message:kind==='formula'?'Pricing formula deleted successfully':'Formula template deleted successfully'};
}

export const pricingWrites = (['formula','template'] as const).flatMap(kind => {
  const path = `${kind==='formula'?formulas:templates}/:id`;
  const common = {available:admin,authorize,version:'1',choices:async(a:StaffOperationActor)=>({activeRecords:(await (kind==='formula'?new SharedRepository().getPricingFormulas(a.organizationId):new SharedRepository().getAllFormulaTemplates(a.organizationId))).map(({id,name})=>({id,name}))})};
  const preview = async(a:StaffOperationActor,id:string,patch:LibraryPatch|null,tx?:StaffOperationTransaction) => {
    const {before,products} = await state(kind,a.organizationId,id,new SharedRepository(tx));
    const affectedProducts = products.map(({id,name})=>({id,name})).sort((a,b)=>a.id.localeCompare(b.id));
    const details = {before,after:patch?{...before,...patch}:kind==='formula'?{...before,isActive:false}:null,products:affectedProducts,productChanges:'None; existing product links and stored costs remain unchanged.'};
    return {summary:`${patch?'Edit':kind==='formula'?'Deactivate':'Delete'} ${kind}: ${before.name}`,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};
  };
  return [
    defineStaffProtected({
      ...common, id:`pricing.edit_${kind}`,
      description:`Edit stored ${kind} metadata without changing its expression or calculator configuration.`,
      transports:[{method:'PATCH',path}], effects:['Update library metadata and audit; product records are not rewritten'],
      input:target.extend({patch:kind==='formula'?formulaPatch:templatePatch}).strict(),
      preview:(a,{id,patch},tx)=>preview(a,id,patch,tx),
      execute:(a,{id,patch},tx)=>writePricingLibrary(tx,a,kind,id,patch),
    }),
    defineStaffProtected({
      ...common, id:`pricing.delete_${kind}`,
      description:kind==='formula'?'Deactivate a library formula without removing product links.':'Permanently remove a template without changing products containing the expression.',
      transports:[{method:'DELETE',path}],effects:[kind==='formula'?'Deactivate formula and record audit':'Delete template and record audit'],
      input:target, preview:(a,{id},tx)=>preview(a,id,null,tx), execute:(a,{id},tx)=>writePricingLibrary(tx,a,kind,id,null),
    }),
  ];
});
