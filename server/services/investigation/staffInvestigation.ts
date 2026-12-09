import { z } from 'zod';
import { defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry } from '../../operations';
import { toPaymentInvestigationSnapshot } from './paymentInvestigationRead';
import { investigationResourceTypeValues, investigationRelationshipValues } from '@shared/investigationContracts';
import { inWorkspace, workspaceEvidence, type EvidenceEdge, type EvidenceRef } from './workspaceEvidence';
import type { FulfillmentDetailDto } from '../fulfillment/types';
import { fingerprint, sealedReadEvidence, type ReadEvidencePolicy } from '../../operations/readEvidence';
import { lineItemArtworkRepository } from '../../storage/lineItemArtwork.repo';
import { pickupActivityOwner } from './investigationService';
import { resolveProductionItemLocation } from '../productionItemLocation';
import { db } from '../../db';

// These are projections of specific mounted screens, not an independent graph repository.
const types = z.enum(investigationResourceTypeValues);
type Kind = z.infer<typeof types>;
const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9:_-]+$/);
const resource = z.object({type:types,id,orderId:id.optional()}).strict();
const limit = z.number().int().min(1).max(20);
const sources = {
  order: ['orders.list','orders.detail','orderId','/api/orders','/orders/'],
  quote: ['quotes.list','quotes.detail','quoteId','/api/quotes','/edit-quote/'],
  customer: ['customers.list','customers.detail','customerId','/api/customers','/customers/'],
  contact: ['contacts.list','contacts.detail','contactId','/api/contacts','/contacts/'],
  invoice: ['invoices.list','invoices.detail','invoiceId','/api/invoices','/invoices/'],
  payment: ['payments.listReceipts','payments.receipt','receiptId','/api/payments','/payments?receipt='],
} as const;
const text = (v:unknown) => typeof v === 'string' || typeof v === 'number' ? String(v).slice(0,160) : undefined;
type Row = Record<string, any>;
function reference(type:keyof typeof sources, row:Row) {
  const key = id.parse(row.id);
  const label = type === 'customer' ? row.companyName : type === 'contact' ? [row.firstName,row.lastName].filter(Boolean).join(' ') :
    type === 'payment' ? row.reference : row.displayNumber || row[`${type}Number`];
  return {type,id:key,label:text(label) || key,href:sources[type][4]+encodeURIComponent(key)};
}

export function registerInvestigationReads(ops:StaffOperationRegistry) {
  const can = async (a:StaffOperationActor, op:string) => {
    if (ops.kindOf(op) !== 'read') return false;
    try { await ops.inspect(op,a); return true; }
    catch (e) { if (e instanceof StaffOperationError && [403,404].includes(e.status)) return false; throw e; }
  };
  const workOp='fulfillment.order_detail';
  const visible = async (a:StaffOperationActor, mode:0|1, kinds:readonly Kind[]) =>
    (await Promise.all(kinds.map(async t => await can(a,inWorkspace(t)?workOp:sources[t][mode]) && (!inWorkspace(t)||mode===1||await can(a,'fulfillment.queue')) ? t : null))).filter((t):t is Kind=>t!==null);
  const policy = (mode:0|1,kinds:readonly Kind[]=types.options) => ({
    available:async (a:StaffOperationActor)=>(await visible(a,mode,kinds)).length>0,
    choices:async (a:StaffOperationActor)=>({resourceTypes:await visible(a,mode,kinds)}), authorize:()=>{},
    transports:[],
  });
  const workspace=async(a:StaffOperationActor,orderId:string)=>{
    const {data}=await ops.readWithReceipt(workOp,a,{orderId});
    const w=data as FulfillmentDetailDto;
    if(!w||w.orderId!==orderId) throw new StaffOperationError(404,'Workspace unavailable');
    return {w,...workspaceEvidence(w)};
  };
  const findWorkspaces=async(a:StaffOperationActor,query:string)=>{
    const {data}=await ops.readWithReceipt('fulfillment.queue',a,{search:query,showArchived:true,page:1,pageSize:5});
    return Promise.all((data as {rows:{orderId:string}[]}).rows.slice(0,5).map(r=>workspace(a,r.orderId)));
  };
  const detail = async (actor:StaffOperationActor, r:z.infer<typeof resource>):Promise<{row:Row;raw:Row;ref:EvidenceRef}> => {
    if(inWorkspace(r.type)){
      if(!await can(actor,workOp))throw new StaffOperationError(404,'Workspace unavailable');
      // Exact tenant locators identify an owning workspace, never authorize the
      // child. Release it only if the actor's native workspace contains that ID.
      let orderId:string|null|undefined=r.type==='fulfillment'?r.id:r.orderId;
      if(!orderId)switch(r.type){
        case 'order_line': orderId=(await lineItemArtworkRepository.getLineItemForOrganization(actor.organizationId,r.id))?.orderId;break;
        case 'artwork': orderId=(await lineItemArtworkRepository.getByIdForOrganization(actor.organizationId,r.id))?.orderId;break;
        case 'pickup_activity': orderId=await pickupActivityOwner(actor.organizationId,r.id);break;
        case 'production_job':orderId=(await resolveProductionItemLocation(db,actor.organizationId,r.id)).orderId;break;
        case 'shipment': {const {data}=await ops.readWithReceipt('fulfillment.shipment_detail',actor,{shipmentId:r.id});const s=data as Row;orderId=s?.primaryOrderId??s?.orderId??s?.orders?.[0]?.orderId;break;}
      }
      if(orderId){const w=await workspace(actor,orderId);const row=w.snapshots.get(`${r.type}:${r.id}`);if(row)return {row,ref:row.resource,raw:w};}
      throw new StaffOperationError(404,'Resource unavailable in the selected workspace. Use its owning orderId from native results.');
    }
    const [,op,key] = sources[r.type];
    const {data} = await ops.readWithReceipt(op,actor,{[key]:r.id});
    const raw = data as Row;
    const row:Row = r.type==='invoice'?raw?.invoice:r.type==='contact'?raw?.contact:r.type==='payment'?raw?.receipt:raw;
    if (!row || row.id!==r.id) throw new StaffOperationError(404,'Resource unavailable');
    return {row,raw,ref:reference(r.type,row)};
  };
  const getSnapshot=async(a:StaffOperationActor,r:z.infer<typeof resource>)=>{
    const {row,ref}=await detail(a,r);
    const current={status:text(row.status),state:text(row.state),updatedAt:row.updatedAt instanceof Date?row.updatedAt.toISOString():text(row.updatedAt)};
    const core={type:r.type,resource:ref,current,displayNumber:text(row.displayNumber)};
    switch(r.type){
      case 'payment':return toPaymentInvestigationSnapshot(row as Parameters<typeof toPaymentInvestigationSnapshot>[0]);
      case 'order':return {...core,orderNumber:text(row.orderNumber),state:text(row.state),statusPillValue:text(row.statusPillValue)??null,legacyStatus:text(row.status),fulfillmentStatus:text(row.fulfillmentStatus),dueDate:row.dueDate};
      case 'customer':return {...core,companyName:text(row.companyName),active:row.isActive??null};
      case 'contact':return {...core,fullName:ref.label,title:text(row.title)};
      case 'invoice':return {...core,invoiceNumber:text(row.invoiceNumber),status:text(row.status),total:text(row.total),quickbooksSyncStatus:text(row.quickbooksSyncStatus),emailStatus:text(row.emailStatus)};
      case 'quote':return {...core,quoteNumber:text(row.quoteNumber),status:text(row.status)};
      default:return row;
    }
  };
  // Durable receipts contain only UUIDs, type/prefix selector and a digest of
  // the exact released fields. Non-UUID legacy handles remain turn-local.
  const prefixes=['','batch-','advance-','payment-'];
  const evidence:ReadEvidencePolicy={version:1,capture(result){const {snapshot}=result as {snapshot:Row},ref=snapshot.resource as EvidenceRef;
    const prefix=ref.type==='payment'?prefixes.findIndex((p,i)=>i>0 && ref.id.startsWith(p)):0;
    if(prefix<0)throw Error('Unverifiable receipt');
    const hash=fingerprint(snapshot),key=z.string().uuid().parse(ref.id.slice(prefixes[prefix].length));
    return {view:types.options.indexOf(ref.type)*4+prefix,rows:[{ref:key,fingerprint:hash},...(ref.orderId?[{ref:z.string().uuid().parse(ref.orderId),fingerprint:hash}]:[])]};},
    async reauthorize(a,{view,rows}){if(!rows.length||rows.length>2)return false;const type=types.options[Math.floor(view/4)];if(!type)return false;
      const snapshot=await getSnapshot(a,{type,id:prefixes[view%4]+rows[0].ref,orderId:rows[1]?.ref});return fingerprint(snapshot)===rows[0].fingerprint;}};
  ops.registerComposedRead(defineStaffRead({ ...policy(0), id:'investigation.search', description:'Search native list candidates and the first five matching fulfillment workspaces, or search inside a known orderId. Keep the owning orderId for workspace links. Results are bounded, not exhaustive. Header search is a different view.',
    input:z.object({query:z.string().trim().min(1).max(160),orderId:id.optional(),resourceTypes:types.array().min(1).max(12).optional(),limit:limit.default(8)}).strict(),
    async read(a,i) {
      const kinds = i.resourceTypes ? Array.from(new Set(i.resourceTypes)) : await visible(a,0,types.options);
      const work=kinds.some(inWorkspace)?(i.orderId?[await workspace(a,i.orderId)]:await findWorkspaces(a,i.query)):[];
      const groups = await Promise.all(kinds.map(async type=>{
        if(inWorkspace(type))return work.flatMap(w=>Array.from(w.snapshots.values()).filter(s=>s.resource.type===type && (!i.orderId || [s.resource.id,s.resource.label,w.order.id,w.order.label].some(v=>v.toLowerCase().includes(i.query.toLowerCase())))).map(s=>({resource:s.resource,status:text(s.status)}))).slice(0,i.limit);
        const {data} = await ops.readWithReceipt(sources[type][0],a,{search:i.query,page:type==='invoice'?'1':1,pageSize:type==='invoice'?String(i.limit):i.limit});
        const page = data as Row;
        const rows:Row[] = type==='customer'?page.data.customers:type==='contact'?page.contacts:type==='payment'?page.rows:type==='invoice'?page.data:page.items;
        return rows.slice(0,i.limit).map(row=>({resource:reference(type,row),status:text(row.status)}));
      }));
      return {matches:groups.flat().slice(0,i.limit),limit:i.limit,coverage:'bounded_list_candidates',exhaustive:false};
    },
  }));
  ops.registerComposedRead(defineStaffRead({...policy(1), id:'investigation.get',description:'Inspect a native detail or workspace item. For workspace children supply orderId from the reference. Search visibility does not grant detail access.',
    input:z.object({resource}).strict(), evidence,recordLink(data){const ref=(data as {snapshot:{resource:EvidenceRef}}).snapshot.resource;return {label:ref.label,href:ref.href,entityId:ref.id};},
    async read(a,{resource:r}) {return {snapshot:await getSnapshot(a,r)};},
  }));
  const relatedInput=z.object({resource,relationships:z.enum(investigationRelationshipValues).array().min(1).max(5).optional(),depth:z.number().int().min(1).max(2).default(1),limit:limit.default(12)}).strict();
  async function readRelated(a:StaffOperationActor,i:z.output<typeof relatedInput>) {
      const root=await detail(a,i.resource),queue=[{node:root,level:1}],edges:Array<EvidenceEdge & {depth:number}>=[],seen=new Set([`${root.ref.type}:${root.ref.id}`]);
      const permits=(rel:EvidenceEdge['relationship'])=>!i.relationships||i.relationships.includes(rel);
      while(queue.length && edges.length<i.limit){const {node:{row,raw,ref},level}=queue.shift()!;
        let next:EvidenceEdge[]=[];
        const add=(type:keyof typeof sources,key:unknown,relationship:EvidenceEdge['relationship'])=>{if(id.safeParse(key).success && permits(relationship))next.push({from:ref,to:reference(type,{id:key}),relationship});};
        const needWorkspace=ref.type==='order' && ['contains_line','has_production_job','has_fulfillment_workspace','has_artwork','fulfills_order'].some(r=>permits(r as EvidenceEdge['relationship']));
        if(inWorkspace(ref.type)||needWorkspace && await can(a,workOp)){
          const w=inWorkspace(ref.type)?raw:await workspace(a,ref.id);next=(w.edges as EvidenceEdge[]).filter(e=>e.from.type===ref.type && e.from.id===ref.id && permits(e.relationship));
        }
        add('customer',row.customerId??raw.customer?.id,'belongs_to_customer');
        if(ref.type==='invoice'){add('order',row.orderId,'invoices_order');if(permits('applies_to_invoice') && await can(a,'payments.invoiceHistory')){
          const {data}=await ops.readWithReceipt('payments.invoiceHistory',a,{invoiceId:ref.id});for(const key of Array.from(new Set((data as Row[]).map(p=>p.receiptLink?.id).filter(Boolean))).slice(0,20))add('payment',key,'applies_to_invoice');}}
        if(ref.type==='payment')for(const key of Array.from(new Set((row.allocations as Row[]).map(entry=>entry.invoiceId))).slice(0,20))add('invoice',key,'applies_to_invoice');
        if(ref.type==='quote')add('order',row.convertedToOrderId,'originated_from_quote');
        if(ref.type==='order'){add('quote',row.quoteId,'originated_from_quote');if(permits('invoices_order') && await can(a,'invoices.list')){const {data}=await ops.readWithReceipt('invoices.list',a,{orderId:ref.id,pageSize:'20'});for(const inv of (data as Row).data)add('invoice',inv.id,'invoices_order');}}
        if(ref.type==='customer'){
          if(permits('has_contact')&&await can(a,'customers.contacts')){const {data}=await ops.readWithReceipt('customers.contacts',a,{customerId:ref.id});for(const c of (data as Row[]).slice(0,20))add('contact',c.id,'has_contact');}
          if(permits('belongs_to_customer')&&await can(a,'orders.list')){const {data}=await ops.readWithReceipt('orders.list',a,{customerId:ref.id,page:1,pageSize:20});for(const o of (data as Row).items)add('order',o.id,'belongs_to_customer');}
        }
        for(const e of next.slice(0,100)){const k=`${e.to.type}:${e.to.id}`;if(seen.has(k))continue;seen.add(k);if(edges.length>=i.limit)break;
          // A displayed predecessor ID is evidence of replacement, not authority to
          // open that retired file. Do not traverse it unless it is still visible.
          if(e.relationship==='supersedes_artwork' && !raw.snapshots?.has(k)){edges.push({...e,depth:level});continue;}
          // Never promote a source label/link into authority over a target (notably a quote).
          try { const known=raw.snapshots?.get(k);const target=known?{row:known,ref:known.resource,raw}:await detail(a,e.to);edges.push({...e,to:target.ref,depth:level});if(level<i.depth)queue.push({node:target,level:level+1}); }
          catch(err){if(!(err instanceof StaffOperationError && [403,404].includes(err.status)))throw err;}
        }
      }
      return {root:root.ref,edges,returnedDepth:i.depth,truncated:edges.length===i.limit,exhaustive:false};
  }
  ops.registerComposedRead(defineStaffRead({...policy(1), id:'investigation.related',description:'Follow bounded native links between orders, lines and production jobs (has_production_job). For persisted job status inspect its snapshot. Receipt-to-invoice edges are not individual collections.',
    input:relatedInput, read:readRelated,
    // Recheck the same bounded projection under current native authority at every hop.
    // A visible root is not proof that the historical targets or labels remain visible.
    evidence:sealedReadEvidence('investigation.related',relatedInput,readRelated),
  }));
  const documents=z.enum(['order','quote','invoice']);
  ops.registerComposedRead(defineStaffRead({ ...policy(1),id:'investigation.history',description:'Recorded native timeline or workspace events; current state is not a recorded event.',
    transports:[],input:z.object({resource,limit:limit.default(12)}).strict(),
    async read(a,i){if(inWorkspace(i.resource.type)){
      const {ref,raw,row}=await detail(a,i.resource);
      if(ref.type==='pickup_activity')return {resource:ref,events:[{eventId:ref.id,occurredAt:row.occurredAt,summary:`Pickup recorded: ${row.quantities.recordedQuantity}`,source:'pickup_handoffs',kind:'recorded_event'},...row.reversals.map((v:Row)=>({eventId:v.eventId,occurredAt:v.occurredAt,summary:`Pickup reversal: ${v.quantity}`,source:'fulfillment_events',kind:'recorded_event'}))].sort((l,r)=>String(r.occurredAt).localeCompare(String(l.occurredAt))).slice(0,i.limit),exhaustive:false};
      if(['order_line','production_job','artwork'].includes(ref.type) && await can(a,'timeline.events')){
        const {data}=await ops.readWithReceipt('timeline.events',a,{orderId:ref.orderId,limit:Math.min(200,i.limit*5)});
        const events=(data as Row[]).filter(e=>[e.metadata?.productionJobId,e.metadata?.orderLineItemId,e.metadata?.entityId].includes(ref.id)).slice(0,i.limit).map(e=>({eventId:text(e.id),occurredAt:e.occurredAt,eventType:text(e.eventType),summary:text(e.message),kind:'recorded_event',source:'timeline'}));return {resource:ref,events,current:row.current,exhaustive:false};}
      const events=(raw.w as FulfillmentDetailDto).events.filter(e=>ref.type==='fulfillment'||e.entityId===ref.id).slice(0,i.limit).map(e=>({eventId:e.id,occurredAt:e.createdAt,eventType:e.eventType,kind:'recorded_event',source:'fulfillment_events'}));return {resource:ref,events,current:row.current,exhaustive:false};}
      if(!documents.safeParse(i.resource.type).success){const {row,ref}=await detail(a,i.resource);return {resource:ref,events:[],current:{status:text(row.status)},exhaustive:false};}
      const {data}=await ops.readWithReceipt('timeline.events',a,{[sources[i.resource.type][2]]:i.resource.id,limit:i.limit});
      return {resource:i.resource,events:(data as Row[]).slice(0,i.limit).map(e=>({eventId:text(e.id),occurredAt:e.occurredAt,eventType:text(e.eventType),summary:text(e.message),kind:'recorded_event'})),limit:i.limit,exhaustive:false};},
  }));
}
