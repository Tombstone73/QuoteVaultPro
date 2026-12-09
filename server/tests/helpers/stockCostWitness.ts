import {expect} from '@jest/globals';
import {randomUUID} from 'node:crypto';
import request from 'supertest';
import {eq,inArray} from 'drizzle-orm';
import {materials,inventoryAdjustments,purchaseOrders,purchaseOrderPayments} from '@shared/schema';
import {db} from '../../db';
import type {StaffOperationActor} from '../../operations';
import type {nativeSiteWitness} from './nativeSiteWitness';

export async function stockCostWitness(w:ReturnType<typeof nativeSiteWitness>,owner:StaffOperationActor,member:StaffOperationActor,otherOrg:string,vendorId:string){
  const org=owner.organizationId,id=randomUUID(),foreign=randomUUID(),poId=randomUUID(),api=request(w.app),rows=[];
  w.bind(id,'stockItem');w.bind(poId,'costOrder');
  const stock=[id,foreign].map((key,i)=>({id:key,organizationId:i?otherOrg:org,sku:key,name:'Fixture sheet',type:'sheet',materialForm:'sheet' as const,inventoryUnit:'sheet',consumptionUnit:'sheet',stockQuantity:i?'88':'10',costPerUnit:'4.25'}));
  await db.insert(materials).values(stock);
  await db.insert(purchaseOrders).values({id:poId,poNumber:poId,organizationId:org,vendorId,createdByUserId:owner.userId,issueDate:new Date('2025-03-07'),revision:1,status:'issued',shippingTotal:'10',grandTotal:'10',originalTotal:'10'});
  const state=async()=>({
    stock:(await db.select({id:materials.id,qty:materials.stockQuantity,cost:materials.costPerUnit}).from(materials).where(inArray(materials.id,[id,foreign])).orderBy(materials.id)).map(r=>({...r,qty:Number(r.qty),cost:Number(r.cost)})),
    moves:(await db.select({org:inventoryAdjustments.organizationId,id:inventoryAdjustments.materialId,actor:inventoryAdjustments.userId,type:inventoryAdjustments.type,movement:inventoryAdjustments.movementType,before:inventoryAdjustments.quantityBefore,after:inventoryAdjustments.quantityAfter,delta:inventoryAdjustments.quantityChange,reason:inventoryAdjustments.reason,notes:inventoryAdjustments.notes,order:inventoryAdjustments.orderId,reorder:inventoryAdjustments.reorderRequestId}).from(inventoryAdjustments).where(inArray(inventoryAdjustments.materialId,[id,foreign]))).map(v=>({...v,before:Number(v.before),after:Number(v.after),delta:Number(v.delta)})),
    po:(await db.select({version:purchaseOrders.version,status:purchaseOrders.status,original:purchaseOrders.originalTotal,grand:purchaseOrders.grandTotal,shipping:purchaseOrders.shippingTotal,costs:purchaseOrders.actualCosts,actual:purchaseOrders.actualTotal,provisional:purchaseOrders.actualProvisional,received:purchaseOrders.receivedDate}).from(purchaseOrders).where(eq(purchaseOrders.id,poId)))[0],
    payments:await db.select({id:purchaseOrderPayments.id}).from(purchaseOrderPayments).where(eq(purchaseOrderPayments.purchaseOrderId,poId)),
  });
  const initial=await state();const restore=async()=>{await db.delete(inventoryAdjustments).where(eq(inventoryAdjustments.materialId,id));await db.update(materials).set({stockQuantity:'10'}).where(eq(materials.id,id));};
  const overdraw={adjustmentMode:'subtract_quantity',quantity:10.5,reason:'miscount'};
  await api.post(`/api/materials/${id}/adjust`).send(overdraw).expect(400);
  expect((await w.dispatch(owner,'inventory.adjust',{materialId:id,...overdraw})).status).not.toBe('succeeded');expect(await state()).toEqual(initial);
  for(const [mode,delta,after,type] of [['add_quantity',2.5,12.5,'manual_add'],['subtract_quantity',-2.5,7.5,'manual_subtract'],['set_quantity',-7.5,2.5,'manual_set']] as const){
    const body={adjustmentMode:mode,quantity:2.5,reason:'miscount',notes:'Cycle count'},args={materialId:id,...body};const post=(key=id)=>api.post(`/api/materials/${key}/adjust`).send(body);
    await post().set('X-Fixture-Peer','1').expect(403);await post(foreign).expect(404);expect((await w.dispatch(member,'inventory.adjust',args)).status).not.toBe('succeeded');expect((await w.dispatch(owner,'inventory.adjust',{...args,materialId:foreign})).status).not.toBe('succeeded');expect(await state()).toEqual(initial);
    const move={org,id,actor:owner.userId,type,movement:'adjustment',before:10,after,delta,reason:'miscount',notes:'Cycle count',order:null,reorder:null};
    rows.push(await w.change(post,owner,'inventory.adjust',args,state,restore,v=>expect(v).toEqual({...initial,stock:initial.stock.map(r=>r.id===id?{...r,qty:after}:r),moves:[move]}),(browser,result)=>expect(browser).toEqual({success:true,data:result,message:'Inventory adjusted'})));
    await restore();
  }
  const body={expectedVersion:0,charge:'freight',total:'12.35',final:true,reason:'Carrier statement',reference:'FRT-42',date:'2025-03-07'},args={purchaseOrderId:poId,body};
  const post=()=>api.post(`/api/purchase-orders/${poId}/actual-costs`).send(body);
  await post().set('X-Fixture-Peer','1').expect(403);expect((await w.dispatch(member,'purchase_orders.actual_cost',args)).status).not.toBe('succeeded');expect(await state()).toEqual(initial);
  rows.push(await w.change(post,owner,'purchase_orders.actual_cost',args,state,async()=>{await db.update(purchaseOrders).set({version:0,actualCosts:{},actualTotal:null,actualProvisional:true}).where(eq(purchaseOrders.id,poId));},v=>expect(v).toEqual({...initial,po:{...initial.po,version:1,actual:'12.35',provisional:false,costs:{freight:{quantity:null,unitCost:null,total:'12.35',final:true,reason:body.reason,reference:body.reference,date:body.date}}}}),(browser,result)=>expect(browser).toEqual({success:true,data:result})));
  const done=await state();await post().expect(409);expect(await state()).toEqual(done);
  return rows;
}
