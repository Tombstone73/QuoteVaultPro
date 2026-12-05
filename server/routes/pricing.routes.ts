import type { Express, Request, RequestHandler } from 'express';
import { z } from 'zod';
import { fromZodError } from 'zod-validation-error';
import { auditLogs, insertFormulaTemplateSchema, insertPricingFormulaSchema, updatePricingFormulaSchema } from '@shared/schema';
import { db } from '../db';
import { SharedRepository } from '../storage/shared.repo';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { pricingReads, pricingWrites, writePricingLibrary } from '../operations/pricingLibrary';

export function registerPricingRoutes(app: Express, middleware: {isAuthenticated:RequestHandler; tenantContext:RequestHandler; isAdmin:RequestHandler}) {
  const {isAuthenticated,tenantContext,isAdmin} = middleware;
  const registry = staffOperationsFor(app);
  for (const op of [...pricingReads,...pricingWrites]) registry.register(op);
  const handle = (run:(req:Request)=>Promise<unknown>):RequestHandler => async(req,res)=>{
    try { res.json(await run(req)); }
    catch (err) {
      if (err instanceof z.ZodError) res.status(400).json({message:fromZodError(err).message});
      else if (err instanceof StaffOperationError) res.status(err.status).json({message:err.message});
      else { console.error('Pricing library request failed:',err); res.status(500).json({message:'Pricing library request failed'}); }
    }
  };
  const read = (id:string)=>handle(req=>registry.read(id,staffActorFromRequest(req),req.params));
  app.get('/api/pricing-formulas',isAuthenticated,tenantContext,read('pricing.list_formulas'));
  app.get('/api/pricing-formulas/:id',isAuthenticated,tenantContext,read('pricing.inspect_formula'));
  app.get('/api/pricing-formulas/:id/products',isAuthenticated,tenantContext,read('pricing.formula_products'));
  app.get('/api/pricing-rules',isAuthenticated,tenantContext,read('pricing.list_rules'));
  app.get('/api/formula-templates',isAuthenticated,tenantContext,isAdmin,read('pricing.list_templates'));
  app.get('/api/formula-templates/:id',isAuthenticated,tenantContext,isAdmin,read('pricing.inspect_template'));
  app.get('/api/formula-templates/:id/products',isAuthenticated,tenantContext,isAdmin,read('pricing.template_products'));

  type Kind = 'formula'|'template';
  const create = (kind:Kind)=>handle(async req=>{
    const actor = staffActorFromRequest(req);
    return db.transaction(async tx=>{
      const repo = new SharedRepository(tx);
      const result = kind==='formula' ? await repo.createPricingFormula(actor.organizationId,insertPricingFormulaSchema.parse(req.body)) : await repo.createFormulaTemplate(actor.organizationId,insertFormulaTemplateSchema.parse(req.body));
      await tx.insert(auditLogs).values({organizationId:actor.organizationId,userId:actor.userId,entityId:result.id,entityType:`pricing_${kind}`,actionType:'CREATE',description:`Created pricing ${kind}`,newValues:result});
      return result;
    });
  });
  const edit = (kind:Kind)=>handle(async req=>{
    const actor = staffActorFromRequest(req), id = req.params.id;
    const patch = kind==='formula'?updatePricingFormulaSchema.parse(req.body):insertFormulaTemplateSchema.partial().parse(req.body);
    const operation = `pricing.edit_${kind}`;
    const definition = pricingWrites.find(op => op.id === operation)!;
    if (definition.input.safeParse({id,patch}).success) {
      return db.transaction(tx => registry.execute(operation,actor,{id,patch},tx));
    }
    // Full expression/config edits are a native admin editor feature, not gateway inputs.
    return db.transaction(tx=>writePricingLibrary(tx,actor,kind,id,patch));
  });
  const remove = (kind:Kind)=>handle(req=>db.transaction(tx=>registry.execute(`pricing.delete_${kind}`,staffActorFromRequest(req),req.params,tx)));
  app.post('/api/pricing-formulas',isAuthenticated,tenantContext,isAdmin,create('formula'));
  app.patch('/api/pricing-formulas/:id',isAuthenticated,tenantContext,isAdmin,edit('formula'));
  app.delete('/api/pricing-formulas/:id',isAuthenticated,tenantContext,isAdmin,remove('formula'));
  app.post('/api/formula-templates',isAuthenticated,tenantContext,isAdmin,create('template'));
  app.patch('/api/formula-templates/:id',isAuthenticated,tenantContext,isAdmin,edit('template'));
  app.delete('/api/formula-templates/:id',isAuthenticated,tenantContext,isAdmin,remove('template'));
}
