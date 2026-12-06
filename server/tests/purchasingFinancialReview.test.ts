import {beforeAll, expect, it, jest} from '@jest/globals';
import {purchaseOrders, purchaseOrderLineItems, purchaseOrderPayments} from '@shared/schema';

jest.unstable_mockModule('../db',()=>({db:{}}));
jest.unstable_mockModule('../services/purchasing/vendorDocumentService',()=>({listVendorDocuments:jest.fn()}));
let registry: ReturnType<typeof import('../services/purchasing/purchaseOrderOperations').registerPurchaseOrderOperations>;
beforeAll(async()=>{const {registerPurchaseOrderOperations}=await import('../services/purchasing/purchaseOrderOperations');registry=registerPurchaseOrderOperations({} as any);});

const actor={organizationId:'org',userId:'user',organizationRole:'owner',permissions:[]} as any;
const po={organizationId:'org',id:'po',poNumber:'PO-1',status:'received',version:7,revision:1,grandTotal:'19.00',originalTotal:'19.00',
  actualTotal:'21.00',actualProvisional:true,shippingTotal:'1.00',taxTotal:'0',otherCharges:[],landedCostAllocation:{method:'value',includeFreight:true},
  actualCosts:{freight:{total:'1.00',quantity:null,unitCost:null,final:true},line:{total:'20.00',quantity:'2',unitCost:'10',final:false,date:'2026-01-01',reason:'private-old-note'}}};
const line={id:'line',materialId:'material',quantityReceived:'2',quantityOrdered:'2',lineTotal:'18.0000',inventoryUnitsPerPurchaseUnit:'5',position:0};
const payment={id:'p1',recordedByUserId:'user',amount:'5.00',voidedAt:null,requestId:'0cc5761a-9e77-40cc-9149-3f78a997c0ae',
  method:'check',paymentDate:'2026-01-03',reference:'123',notes:null};
const body={requestId:payment.requestId,amount:'5',method:'check',paymentDate:payment.paymentDate,reference:'123'};
const voided={...payment,id:'p2',amount:'99.00',requestId:'other',voidedAt:'2026-01-05',voidedByUserId:'user',voidReason:'duplicate'};
function review(action:string, args:object, order=po, payments:object[]=[payment,voided]) {
  const tables=new Map<unknown,object[]>([[purchaseOrders,[order]],[purchaseOrderLineItems,[line]],[purchaseOrderPayments,payments]]);
  const tx={select:()=>({from:(t:unknown)=>({where:()=>{
    const rows=tables.get(t);if (!rows) throw Error('Unexpected read');
    return Object.assign(Promise.resolve(rows),{orderBy:()=>rows});
  }})})}; // No mutation or external-service interface exists on this transaction.
  return registry.preview('purchase_orders.'+action,actor,{purchaseOrderId:'po',...args},tx as any);
}

it('reviews replacement cost, recalculated material unit costs, final payable and PO version',async()=>{
  const args={body:{lineId:'line',expectedVersion:7,quantity:'2',unitCost:'12.345',final:true,date:'2026-02-01',reason:'new invoice'}};
  const result=await review('actual_cost',args);
  expect(result.preview.details.costEffect).toMatchObject({key:'line',audit:'ACTUAL_COST',
    before:{entry:{total:'20.00',final:false},actualTotal:'21.00',actualProvisional:true,originalTotal:'19.00',version:7,
      ledger:{totalPaid:'5.00',balance:null},landedCosts:{lines:[{lineId:'line',amount:'1.00',purchaseUnitCost:'10.5000',inventoryUnitCost:'2.1000'}]}},
    after:{entry:{total:'24.69',final:true},actualTotal:'25.69',actualProvisional:false,originalTotal:'19.00',version:8,
      ledger:{totalPaid:'5.00',balance:'20.69'},landedCosts:{lines:[{lineId:'line',amount:'1.00',purchaseUnitCost:'12.8450',inventoryUnitCost:'2.5690'}]}}});
  expect(JSON.stringify(result)).not.toContain('private-old-note');
  for (const field of ['reason','reference']) {
    const changed = await review('actual_cost',args,{...po,actualCosts:{...po.actualCosts,line:{...po.actualCosts.line,[field]:'private-amendment'}}});
    expect(changed.revision).not.toBe(result.revision);
    expect(changed.preview.details).toEqual(result.preview.details);
    expect(JSON.stringify(changed)).not.toContain('private-amendment');
  }
  expect((await review('actual_cost',args,{...po,actualCosts:{...po.actualCosts,line:{...po.actualCosts.line,total:'19.00'}}})).revision).not.toBe(result.revision);
  await expect(review('actual_cost',{body:{...args.body,quantity:'3'}})).rejects.toThrow(/match receiving/);
});

it('projects record and void using active ledger entries, without advancing the PO version',async()=>{
  const order={...po,actualProvisional:false};
  const record=await review('record_payment',{body:{...body,requestId:'3fc12e32-a647-4cec-b94b-ea09f8ee9d86',amount:'17'}},order);
  expect(record.preview.details.paymentEffect).toMatchObject({audit:'PAYMENT_RECORDED',before:{version:7,totalPaid:'5.00',balance:'16.00'},after:{version:7,totalPaid:'22.00',balance:'-1.00',status:'paid'}});
  const correction=await review('void_payment',{paymentId:'p1',body:{reason:'duplicate'}},order);
  expect(correction.preview.details.paymentEffect).toMatchObject({audit:'PAYMENT_VOIDED',paymentId:'p1',before:{version:7,totalPaid:'5.00'},after:{version:7,totalPaid:'0.00',balance:'21.00',status:'unpaid'}});
});

it('matches exact idempotent retries, rejects conflicts and does not invent a provisional balance',async()=>{
  for(const [action,args] of [['record_payment',{body}],['void_payment',{paymentId:'p2',body:{reason:'duplicate'}}]] as const){
    const {preview}=await review(action,args);
    const change=preview.details.paymentEffect as any;
    expect(change.audit).toBeNull();expect(change.before).toEqual(change.after);expect(change.after.balance).toBeNull();
  }
  await expect(review('record_payment',{body:{...body,amount:'6'}})).rejects.toThrow(/different payment/);
  await expect(review('void_payment',{paymentId:'p2',body:{reason:'different reason'}})).rejects.toThrow(/already voided/);
});
