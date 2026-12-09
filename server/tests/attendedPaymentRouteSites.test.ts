import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {expect,test} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {z} from 'zod';
import {StaffOperationRegistry,defineStaffRead,attendedPaymentDecision} from '../operations';

// Inspect callback bodies, not registry transport metadata or file-wide string matches.
function callbackCalls(file:string,path:string){
  const ast=ts.createSourceFile(file,readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true);
  let calls:string[]|undefined;
  function visit(node:ts.Node){if(ts.isCallExpression(node)&&node.arguments[0]&&ts.isStringLiteral(node.arguments[0])&&node.arguments[0].text===path){const cb=node.arguments[node.arguments.length-1];if(ts.isCallExpression(cb)&&cb.expression.getText(ast).endsWith('.bindAttendedPost')){expect(cb.arguments.length).toBe(1);calls=[cb.arguments[0].getText(ast)];}else if(ts.isArrowFunction(cb)||ts.isFunctionExpression(cb)){calls=[];function scan(n:ts.Node){if(ts.isCallExpression(n))calls!.push(n.expression.getText(ast));ts.forEachChild(n,scan);}scan(cb.body);}}ts.forEachChild(node,visit);}visit(ast);return calls;
}
test.each([
 ['groupedStripePayments','/api/invoices/customer-payment/stripe/create-intent','groupedBrowserStart'],['groupedStripePayments','/api/invoices/customer-payment/stripe/confirm','groupedBrowserConfirm'],['groupedStripePayments','/api/invoices/customer-payment/stripe/status','groupedBrowserStatus'],['groupedStripePayments','/api/invoices/customer-payment/stripe/validate','groupedBrowserValidate'],['groupedStripePayments','/api/invoices/customer-payment/stripe/recover','selectionRecoveryBrowser'],
 ['mvpInvoicing','/api/invoices/:id/payments/stripe/create-intent','invoiceBrowserStart'],['mvpInvoicing','/api/invoices/:id/payments/stripe/confirm','invoiceBrowserConfirm'],['mvpInvoicing','/api/invoices/:id/payments/stripe/validate','invoiceBrowserValidate'],
 ['paymentProvider','/api/payments/eps/hosted-session','createHostedSession'],['paymentProvider','/api/payments/eps/record-hosted-result','recordHostedResult'],
])('original %s %s callback calls %s',(file,path,service)=>expect(callbackCalls(`server/routes/${file}.routes.ts`,path)).toContain(service));

test('mutating operation, HTTP mount, actor or private schema never reaches the attended writer',async()=>{
  const registry=new StaffOperationRegistry(),path='/api/synthetic/attended';let allowed=true,calls=0;
  const input=z.object({safeId:z.string()}).strict();const privateInput=z.object({browserOnly:z.literal('fixture')}).strict();
  const decision=attendedPaymentDecision(path,privateInput,async(_actor,_body,_req,res)=>{calls++;return res.json({browserSecret:'fixture-only'});});
  registry.register(defineStaffRead({id:'fixture.payment',description:'Synthetic policy',available:()=>allowed,authorize:()=>{},transports:[decision],input,read:()=>({safe:true})}));
  expect(()=>registry.bindAttendedPost({...decision})).toThrow();expect(()=>registry.bindAttendedPost(attendedPaymentDecision(path,privateInput,async()=>({bypass:true})))).toThrow();
  expect(registry.coverage()[0].transports).toEqual([]);
  const handler=registry.bindAttendedPost(decision);const app=express();app.use(express.json());app.use((req,_res,next)=>{Object.assign(req,{organizationId:'o',orgRole:'admin',user:{id:'u'}});next();});app.post(path,handler);app.post(path+'X',handler);
  await request(app).post(path+'X').send({browserOnly:'fixture'}).expect(404);await request(app).post(path).send({safeId:'x'}).expect(400);allowed=false;await request(app).post(path).send({browserOnly:'fixture'}).expect(404);expect(calls).toBe(0);
  allowed=true;await request(app).post(path).send({browserOnly:'fixture'}).expect(200);const actor={userId:'u',organizationId:'o',organizationRole:'admin',permissions:[]};expect(JSON.stringify(await registry.inspect('fixture.payment',actor))).not.toContain('browserOnly');await expect(registry.read('fixture.payment',actor,{browserOnly:'fixture'})).rejects.toThrow();expect(await registry.read('fixture.payment',actor,{safeId:'x'})).toEqual({safe:true});expect(calls).toBe(1);
});
