import type { Express, Request, RequestHandler } from 'express';
import { z } from 'zod';
import { fromZodError } from 'zod-validation-error';
import { db } from '../db';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { pricingReads, pricingWrites } from '../operations/pricingLibrary';
import { capturePricingInput, pricingEditorResult, pricingInputOperations, type PricingInputOperation } from '../operations/pricingLibraryInput';

export function registerPricingRoutes(app: Express, middleware: {isAuthenticated:RequestHandler; tenantContext:RequestHandler; isAdmin:RequestHandler}) {
  const {isAuthenticated,tenantContext,isAdmin} = middleware;
  const registry = staffOperationsFor(app);
  for (const op of [...pricingReads,...pricingWrites,...pricingInputOperations]) registry.register(op);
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
  const submit = (operation:PricingInputOperation, metadataOperation?:string)=>handle(async req=>{
    const actor=staffActorFromRequest(req), id=req.params.id ?? null;
    const prepare=req.get('X-Native-Input-Mode') === 'capture';
    const metadata=pricingWrites.find(op=>op.id===metadataOperation);
    const args={id,patch:req.body};
    return db.transaction(async tx=>{
      if (!prepare && metadata && metadata.input.safeParse(args).success) return registry.execute(metadata.id,actor,args,tx);
      const captured=await capturePricingInput(operation,actor,id,req.body,tx);
      if (prepare) return captured;
      return pricingEditorResult(await registry.execute(operation,actor,{captureId:captured.captureId},tx) as object);
    },{isolationLevel:'serializable'});
  });
  const remove = (kind:Kind)=>handle(req=>db.transaction(tx=>registry.execute(`pricing.delete_${kind}`,staffActorFromRequest(req),req.params,tx)));
  app.post('/api/pricing-formulas',isAuthenticated,tenantContext,isAdmin,submit('pricing.create_formula'));
  app.patch('/api/pricing-formulas/:id',isAuthenticated,tenantContext,isAdmin,submit('pricing.apply_formula_input','pricing.edit_formula'));
  app.delete('/api/pricing-formulas/:id',isAuthenticated,tenantContext,isAdmin,remove('formula'));
  app.post('/api/formula-templates',isAuthenticated,tenantContext,isAdmin,submit('pricing.create_template'));
  app.patch('/api/formula-templates/:id',isAuthenticated,tenantContext,isAdmin,submit('pricing.apply_template_input','pricing.edit_template'));
  app.delete('/api/formula-templates/:id',isAuthenticated,tenantContext,isAdmin,remove('template'));
}
