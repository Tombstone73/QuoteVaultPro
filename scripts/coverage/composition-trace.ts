import type {Express} from 'express';
import {mock} from 'node:test';
import {db} from '../../server/db';
import {membershipFixture} from './membership-fixture';
import {staffOperationsFor} from '../../server/operations';

// Drive real installed composition bodies and real mounted HTTP handlers from
// opposite sides. Substitute row shapes only after observing the selected leaf.
export async function compositionTrace(app:Express){
  const reg=staffOperationsFor(app),actor={userId:'composition-user',organizationId:'composition-org',organizationRole:'owner',permissions:['assistant.internal_staff']};
  const k='3cd2e462-1e73-4f73-a083-88db0e7d2546',receipt='payment-'+k;
  const types=['order','quote','customer','contact','invoice','payment'];
  const lists=['orders.list','quotes.list','customers.list','contacts.list','invoices.list','payments.listReceipts'];
  const details=['orders.detail','quotes.detail','customers.detail','contacts.detail','invoices.detail','payments.receipt'];
  const leaves=[...lists,...details,'fulfillment.queue','fulfillment.order_detail','fulfillment.shipment_detail','payments.invoiceHistory','customers.contacts','timeline.events'];
  const order={id:k,orderNumber:'1',state:'open',statusPillValue:'new'},payment={id:receipt,allocations:[]};
  const workspace={orderId:k,orderNumber:'1',lineItems:[],events:[],pickupHandoffs:[],productionSummary:[],shipments:[{id:k,allocations:[]}]};
  const rows:Record<string,unknown>={'orders.list':{items:[]},'quotes.list':{items:[]},'customers.list':{data:{customers:[]}},'contacts.list':{contacts:[]},'invoices.list':{data:[]},'payments.listReceipts':{rows:[]},'orders.detail':order,'quotes.detail':order,'customers.detail':order,'contacts.detail':{contact:order},'invoices.detail':{invoice:order},'payments.receipt':{receipt:payment},'fulfillment.queue':{rows:[{orderId:k}]},'fulfillment.order_detail':workspace,'fulfillment.shipment_detail':{orderId:k},'payments.invoiceHistory':[],'customers.contacts':[],'timeline.events':[]};
  const errors:string[]=[],deps:Record<string,Set<string>>={},staff:Record<string,string[]>={};
  const original=reg.read.bind(reg),seen=new Set<string>();let current='';
  const membership=mock.method(db,'select',membershipFixture(actor.userId,actor.organizationId,()=>({role:'owner',active:true})));
  const reads=mock.method(reg,'read',async(id:string,a:any,args:any)=>{
    if(!current)return original(id,a,args);
    if(!leaves.includes(id)||reg.kindOf(id)!=='read'||a.organizationId!==actor.organizationId||a.userId!==actor.userId)throw Error(`unexpected or unavailable leaf ${id}`);
    seen.add(id);return rows[id];
  });
  // Keep the outer entry real. Intercept only receipt projection for selected
  // leaves: receipt serialization and repository persistence are not parity proof.
  const receiptSpy=mock.method(reg,'readWithReceipt',async(id:string,a:any,args:any)=>({data:await reg.read(id,a,args),receipt:null}));
  const inspect=mock.method(reg,'inspect',async(id:string)=>{if(reg.kindOf(id)!=='read'||!leaves.includes(id))throw Error('dependency unavailable: '+id);return {id};}); // avoid loading live choice data; no authorization credit
  async function sample(id:string,args:any){current=id;seen.clear();try{await original(id,actor,args);if(!seen.size)throw Error('no native read');for(const dep of seen)(deps[id]??=new Set()).add(dep);}catch(e){errors.push(`${id} ${JSON.stringify(args)}: ${String(e)}`);}}
  try{
    for(const [i,type] of types.entries()){
      const resource={type,id:type==='payment'?receipt:k};
      for(const action of ['get','related','history'])await sample('investigation.'+action,{resource});
      await sample('investigation.search',{query:'1',resourceTypes:[type]});
      if(!deps['investigation.search']?.has(lists[i])||!deps['investigation.get']?.has(details[i]))errors.push(`missing ${type} list/detail read`);
    }
    await sample('investigation.search',{query:'1',resourceTypes:['shipment']});
    for(const action of ['get','related','history'])await sample('investigation.'+action,{resource:{type:'shipment',id:k}});
    current='orders.current_status';seen.clear();
    const absent=await original(current,actor,{});if(absent!==null||seen.size)errors.push('current status consulted record without active order');
    const status=await original(current,{...actor,currentOrderId:k},{});if((status as any)?.orderId!==k)errors.push('current order status did not resolve target');deps[current]=new Set(seen);
    // These paths are the independently selected staff screens, not transports
    // declared by the compositions. Registry IDs are observed, never assigned.
    const paths=['/api/orders','/api/quotes','/api/customers','/api/contacts','/api/invoices','/api/payments','/api/orders/:id','/api/quotes/:id','/api/customers/:id','/api/contacts/:id','/api/invoices/:id','/api/payments/receipts/:id','/api/fulfillment/queue','/api/fulfillment/orders/:orderId','/api/fulfillment/shipments/:shipmentId','/api/invoices/:id/payments','/api/customers/:customerId/contacts','/api/timeline'];
    for(const path of paths){current='staff';seen.clear();const layers=app._router.stack.filter((s:any)=>s.route?.methods.get&&[s.route.path].flat().includes(path));if(layers.length!==1){errors.push('missing/ambiguous staff witness: '+path);continue;}
      const req:any={user:{id:actor.userId,accountType:'STAFF'},organizationId:actor.organizationId,actorOrgRole:'owner',orgRole:'owner',params:{id:path.includes('/receipts/')?receipt:k,customerId:k,shipmentId:k,orderId:k},query:{},body:{},get:()=>undefined,header:()=>undefined};
      const res:any={status(){return this;},json(){return this;},set(){return this;},setHeader(){return this;}};
      try{await layers[0].route.stack.at(-1).handle(req,res);}catch(e){errors.push(`staff witness ${path}: ${String(e)}`);}
      for(const id of seen)(staff[id]??=[]).push('GET '+path);
    }
  }finally{inspect.mock.restore();receiptSpy.mock.restore();reads.mock.restore();membership.mock.restore();}
  return {edges:Object.fromEntries(Object.entries(deps).map(([id,edges])=>[id,[...edges].sort()])),staff,errors};
}
