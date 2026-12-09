import {randomUUID} from 'node:crypto';
import {expect} from '@jest/globals';
import request from 'supertest';
import {customers, materials, orderLineItems, orders, products} from '@shared/schema';
import {db} from '../../db';
import type {StaffOperationActor} from '../../operations';
import type {nativeSiteWitness} from './nativeSiteWitness';

export async function dashboardWitness(w:ReturnType<typeof nativeSiteWitness>,owner:StaffOperationActor,member:StaffOperationActor,foreign:string){
  const api=request(w.app), org=owner.organizationId, rows=[];
  const [customer,outside]=await db.insert(customers).values([org,foreign].map(organizationId=>({organizationId,companyName:'Dashboard buyer'}))).returning();
  const [product,otherProduct]=await db.insert(products).values([org,foreign].map(organizationId=>({organizationId,name:'Banner',description:'Dashboard fixture',pricingMode:'flat' as const,pricingProfileKey:'default'}))).returning();
  const amounts=['12.35','7.00','98.76'];
  const jobs=await db.insert(orders).values(amounts.map((total,i)=>({organizationId:i===2?foreign:org,customerId:i===2?outside.id:customer.id,
    orderNumber:String(8310+i),jobNumber:8310+i,createdByUserId:owner.userId,label:i===1?'Other job':'Window banner',statusPillValue:'New',subtotal:total,tax:'0',total}))).returning();
  await db.insert(orderLineItems).values(jobs.map((job,i)=>({orderId:job.id,productId:i===2?otherProduct.id:product.id,description:'Print',quantity:1,unitPrice:amounts[i],totalPrice:amounts[i]})));
  const [paper]=await db.insert(materials).values(['Paper','Vinyl','Inactive','Foreign'].map((name,i)=>({organizationId:i===3?foreign:org,sku:randomUUID(),name,type:'sheet',materialForm:'sheet' as const,inventoryUnit:'sheet',consumptionUnit:'sheet',costPerUnit:'1',isActive:i!==2,stockQuantity:'1.25',minStockAlert:['10','2','50','100'][i]}))).returning();

  const summary='reports.dashboard.summary',work='reports.dashboard.work_value',low='reports.dashboard.low_inventory';
  const get=(path:string)=>api.get('/api/dashboard/'+path);
  for(const a of [owner,member]){
    const finance=a===owner;
    rows.push(await w.inspect(()=>finance?get('summary'):get('summary').set('X-Fixture-Peer','1'),a,summary,{},v=>{
      expect(v.activeProductionValue).toEqual(finance?{newCents:1935,totalCents:1935,inProductionCents:0}:null);
      expect(v.criticalAlerts.lowInventoryItems).toBe(2);
      expect(v.criticalAlerts.overdueInvoices).toBe(finance?3:null);
      expect(v.fulfillmentFinance.unpaidAmountCents).toBe(finance?30000:null);
    }));
  }
  const args={status:'new',search:'Window banner',page:1};
  rows.push(await w.inspect(()=>get('work-value').query(args),owner,work,args,v=>{
    expect(v.summary.new).toEqual({count:2,valueCents:1935});
    expect(v.filtered).toEqual({count:1,valueCents:1235});
    expect(v.rows).toEqual([expect.objectContaining({id:jobs[0].id,orderId:jobs[0].id,customerId:customer.id,status:'New',valueCents:1235})]);
    expect(v.pagination).toEqual({page:1,totalPages:1,pageSize:50});
  }));
  rows.push(await w.inspect(()=>get('low-inventory').set('X-Fixture-Peer','1').query({limit:1}),member,low,{limit:1},v=>expect(v).toEqual({items:[{id:paper.id,name:'Paper',currentQty:1.25,reorderThreshold:10,unit:'sheet',supplier:null}]})));
  await get('work-value').set('X-Fixture-Peer','1').expect(403);
  expect((await w.dispatch(member,work,args)).status).toBe('rejected');
  await get('work-value').query({page:0}).expect(400);
  expect((await w.dispatch(owner,work,{page:0})).status).toBe('rejected');
  for(const [path,id] of [['summary',summary],['work-value',work],['low-inventory',low]]){
    await get(path).set('X-Organization-Id',foreign).expect(403);
    expect((await w.dispatch({...owner,organizationId:foreign},id,{})).status).not.toBe('succeeded');
    expect((await w.dispatch(owner,id,{organizationId:foreign})).status).toBe('rejected');
  }
  return rows;
}
