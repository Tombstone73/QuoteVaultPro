import {z} from 'zod';
import {and,eq} from 'drizzle-orm';
import {auditLogs,orders,userOrganizations} from '@shared/schema';
import {createRedoOrderSchema,redoOrderPreviewSchema} from '@shared/orderRedo';
import {db} from '../db';
import {OrdersRepository} from '../storage/orders.repo';
import {duplicateOrder,previewRedoOrder,reviewOrderCopy} from '../services/orderDuplicationService';
import {inspectDeleteEffects} from './customerCascade';
import {fingerprint} from './readEvidence';
import {defineStaffProtected,defineStaffRead,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from './index';

const target=z.object({orderId:z.string().min(1)}).strict();
const policy={available:async(a:StaffOperationActor,tx?:StaffOperationTransaction)=>{
  if(a.organizationRole!=='admin'&&a.organizationRole!=='owner')return false;
  const membership=(tx??db).select({role:userOrganizations.role}).from(userOrganizations).where(and(eq(userOrganizations.userId,a.userId),
    eq(userOrganizations.organizationId,a.organizationId),eq(userOrganizations.isActive,true))).limit(1);
  const [row]=await (tx?membership.for('share'):membership);
  return row?.role==='admin'||row?.role==='owner';
},authorize:()=>{}};
const copyReceipt=async(a:StaffOperationActor,{orderId}:{orderId:string},tx?:StaffOperationTransaction)=>{
  const [row]=await (tx??db).select({id:orders.id}).from(orders).where(and(eq(orders.id,orderId),eq(orders.organizationId,a.organizationId)));
  if(!row)throw new StaffOperationError(404,'Order not found.');
};
const native=Symbol('native order response');
type Actor=StaffOperationActor & {[native]?:{name:string|null}};
export const nativeCopyActor=(a:StaffOperationActor,name:string|null):Actor=>({...a,[native]:{name}});
const source=(a:Actor,id:string)=>({organizationId:a.organizationId,actorUserId:a.userId,actorOrgRole:a.organizationRole??'',actorName:a[native]?.name??a.email,sourceOrderId:id});
const transact=<T>(tx:StaffOperationTransaction|undefined,fn:(t:StaffOperationTransaction)=>Promise<T>)=>tx?fn(tx):db.transaction(fn);
const project=(a:Actor,row:Awaited<ReturnType<typeof duplicateOrder>>)=>a[native]?row:row&&{orderId:row.id,orderNumber:row.orderNumber};
const effects=['Create a new commercial order, invoice, lines, artwork links, normal production intake and audit records; source history stays on the source order'];

export const duplicateCommercialOrder=defineStaffProtected({...policy,id:'orders.duplicate',version:'1',description:'Duplicate a commercial order without carrying over execution history.',input:target,
  transports:[{method:'POST',path:'/api/orders/:id/duplicate'}],effects,authorizeReceipt:copyReceipt,
  preview:(a,{orderId},tx)=>transact(tx,t=>reviewOrderCopy(t,source(a,orderId))),
  execute:async(a,{orderId},tx)=>project(a,await duplicateOrder(source(a,orderId),tx))});

export const previewReplacement=defineStaffRead({...policy,id:'orders.preview_redo',description:'Review replacement pricing for selected order lines.',input:target.extend({details:redoOrderPreviewSchema}),
  transports:[{method:'POST',path:'/api/orders/:id/redo/preview'}],read:(a,{orderId,details})=>previewRedoOrder({...source(a,orderId),details})});
export const createReplacement=defineStaffProtected({...policy,id:'orders.redo',version:'1',description:'Create a replacement order from reviewed source lines and pricing.',input:target.extend({redo:createRedoOrderSchema}),
  transports:[{method:'POST',path:'/api/orders/:id/redo'}],effects,authorizeReceipt:copyReceipt,
  preview:(a,{orderId,redo},tx)=>transact(tx,async t=>{
    const review=await reviewOrderCopy(t,source(a,orderId),redoOrderPreviewSchema.parse((({confirmed,pricingReview,...details})=>details)(redo)));
    if(redo.disposition==='charge_customer' && review.details.pricing?.reviewKey!==redo.pricingReview)throw new StaffOperationError(409,'Review the current replacement pricing before confirming.');
    return review;
  }),execute:async(a,{orderId,redo},tx)=>project(a,await duplicateOrder({...source(a,orderId),redo},tx))});

export const deleteCommercialOrder=defineStaffProtected({...policy,id:'orders.delete',version:'1',description:'Permanently delete an order after checking production history and reviewing dependent records.',input:target,
  transports:[{method:'DELETE',path:'/api/orders/:id'}],effects:['Delete the order, apply the reviewed cascade and detachments, and record a deletion audit'],
  preview:(a,{orderId},tx)=>transact(tx,async t=>{
    const order=await new OrdersRepository(t).lockDeletableOrder(a.organizationId,orderId);
    if(!order)throw new StaffOperationError(404,'Order not found.');
    const {effects,stamps}=await inspectDeleteEffects('orders',a.organizationId,orderId,t,false,!!tx);
    return {summary:`Delete order ${order.orderNumber} and apply ${effects.length} dependent changes`,details:{orderId,orderNumber:order.orderNumber,status:order.status,state:order.state,effects},revision:fingerprint([order,effects,stamps])};
  }),execute:async(a:Actor,{orderId},tx)=>{
    const repo=new OrdersRepository(tx),order=await repo.lockDeletableOrder(a.organizationId,orderId);
    if(order){await repo.deleteOrder(a.organizationId,orderId);await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a[native]?.name??a.email,actionType:'DELETE',entityType:'order',entityId:orderId,entityName:order.orderNumber,description:`Deleted order ${order.orderNumber}`});}
    return {message:'Order deleted successfully'};
  }});
