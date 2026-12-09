import { expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { staffOperationsFor } from '../operations';
import type { AssistantOperatorTrustedContext } from '../services/assistant/operatorRuntime';

jest.unstable_mockModule('../db', () => ({ db:{},pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false }));
const billing=await import('../services/orderBillingService');
const holds=await import('../services/orderCreditHoldService');
const tracking=await import('../services/shipmentTrackingService');
jest.unstable_mockModule('../services/orderBillingService', () => ({...billing,readOrderBillingDecision:async()=>null}));
jest.unstable_mockModule('../services/orderCreditHoldService', () => ({...holds,projectOrderCreditHolds:async (_org:string, rows:unknown[])=>rows}));
jest.unstable_mockModule('../services/shipmentTrackingService', () => ({...tracking,projectOrderShipmentTracking:async (_org:string, rows:unknown[])=>rows}));

test('the open order releases only the native workflow state and pill; history verifies them again', async () => {
  const {registerOrderRoutes}=await import('../routes/orders.routes');
  const {registerSearchRoutes}=await import('../routes/search.routes');
  const {storage}=await import('../storage');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const orderId='30248dbd-58bb-4523-8195-04a379a16200';
  const row={id:orderId, displayNumber:'ORD-31',orderNumber:'31',state:'open',statusPillValue:'Printing',billingStatus:'unbilled', privateMarker:'NOT-STATUS'};
  const load=jest.spyOn(storage,'getOrderById').mockImplementation(async(org,id)=>org==='one' && id===orderId ? row as never : undefined);
  try {
    const app=express(), auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:'one', orgRole:'employee',user:{id:'staff'}});next();};
    await registerOrderRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:auth,isAdminOrOwner:auth});
    registerSearchRoutes(app,{isAuthenticated:auth,tenantContext:auth});
    const native=(await request(app).get(`/api/orders/${orderId}`).expect(200)).body;
    const registry=staffOperationsFor(app), gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
    const actor={organizationId:'one', userId:'staff',organizationRole:'employee',permissions:['assistant.internal_staff']};
    const dispatch=(entityType:string,organizationId='one',args:Record<string,unknown>={})=>gateway.execute({toolName:'application.dispatch',arguments:{operation:'orders.current_status',arguments:args},context:{scope:{...actor,organizationId},actor,permissions:actor.permissions, context:{entityType,entityId:orderId}} as unknown as AssistantOperatorTrustedContext});
    expect((await dispatch('order')).result?.data).toEqual({orderId,orderNumber:native.displayNumber,state:native.state,statusPillValue:native.statusPillValue});
    expect((await dispatch('quote')).status).toBe('not_found');
    expect((await dispatch('order','other')).status).toBe('not_found');
    expect((await dispatch('order','one',{orderId})).status).toBe('rejected');
    const {receipt}=await registry.readWithReceipt('orders.current_status',{...actor,currentOrderId:orderId},{});
    await registry.verifyReadReceipt('orders.current_status',actor,receipt);
    const investigation=await registry.readWithReceipt('investigation.get',actor,{resource:{type:'order',id:orderId}});
    expect(investigation.data).toMatchObject({snapshot:{state:native.state,statusPillValue:native.statusPillValue}});
    await registry.verifyReadReceipt('investigation.get',actor,investigation.receipt);
    row.statusPillValue='Finishing';
    await expect(registry.verifyReadReceipt('orders.current_status',actor,receipt)).rejects.toMatchObject({status:403});
    await expect(registry.verifyReadReceipt('investigation.get',actor,investigation.receipt)).rejects.toMatchObject({status:403});
  } finally {load.mockRestore();}
});
