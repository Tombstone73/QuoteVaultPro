import { purchasingAttestationReason, supportsProvisionalTax, type Evidence } from '../services/assistant/vendorPurchasingPreparation';

function check(columns:string, quantity='2', unitCost='12', lineTotal='24') {
  const excerpt=`Board SKU-2 2 in x 12 ft ${columns}`;
  const evidence:Evidence={documentTitle:'Order Confirmation',vendorName:'Board Supply',invoiceRef:null,poNumber:null,documentDate:null,currency:null,
    subtotal:lineTotal,freight:'0',total:lineTotal,tax:null,otherCharges:[],lines:[{description:'Board',vendorSku:'SKU-2',unit:'item',excerpt,quantity,unitCost,lineTotal}]};
  const original=`Board Supply Order Confirmation\n${excerpt}\nSubtotal ${lineTotal}\nFreight 0\nTotal ${lineTotal}`;
  return {reason:purchasingAttestationReason(evidence,original,true),provisional:supportsProvisionalTax(evidence,original)};
}

describe('source line economics',()=>{
  it.each(['Qty: 2 item Unit price: $12 Line total: $24','$12 /item 2 /qty $24 /total','$12 / item 2 / qty $24 / total','item | $24 | 2 | $12','Line total: 24 Price: 12 Qty=2 item'])('accepts reconciled columns: %s',columns=>{
    expect(check(columns)).toEqual({reason:null,provisional:true});
  });
  it.each([
    ['an explicitly swapped price and quantity','Qty: 12 item Unit price: $2 Line total: $24'],
    ['inconsistent printed unit price and extended cost cannot be exchanged','$24 /item 2 /qty $12 /total'],
    ['a money-marked quantity','item $2 12 $24'],
    ['two unlabeled reciprocal interpretations','item 2 12 24'],
    ['a bare word between unmarked columns','item 12 qty 2 total 24'],
    ['ambiguous reciprocals with extra decimal places','item 2 12.0000 24'],
    ['a missing quantity that also occurs in the SKU and size','item $12 $24'],
    ['an extra price','2 item $12 $24 $12'],
    ['an inconsistent extension','2 item $12 $23'],
  ])('rejects %s',(_,columns)=>{
    expect(check(columns)).toEqual({reason:expect.stringMatching(/line 1/i),provisional:false});
  });
  it('rejects an extension that is printed and transcribed but arithmetically wrong',()=>{
    expect(check('2 item $12 $23','2','12','23')).toEqual({reason:expect.stringMatching(/line 1/i),provisional:false});
  });
  it('requires separate occurrences even when all three amounts agree',()=>{
    expect(check('1 item $1 $1','1','1','1')).toEqual({reason:null,provisional:true});
    expect(check('1 item $1','1','1','1').reason).not.toBeNull();
  });
});
