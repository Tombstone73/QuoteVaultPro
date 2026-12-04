import { revisePurchasingEvidence as revise, vendorPurchasingRequestSchema, type Evidence } from '../services/assistant/vendorPurchasingPreparation';

const row = { description:'Sheet', vendorSku:'A1', quantity:'3', unit:'ea', unitCost:'1.335', lineTotal:'4.0050', excerpt:'A1 Sheet 3 ea @ 1.335 = 4.0050' };
const source:Evidence = { documentTitle:'Order Confirmation', vendorName:'Example', invoiceRef:null, documentDate:null, poNumber:null, currency:null,
  subtotal:'4.01', freight:'2', tax:null, total:null, otherCharges:[{description:'Handling',amount:'1'}], lines:[row] };
const shipping='Shipping Total: $2.00', closing='Total before tax | USD $7.01';
const text=['\u{1F4C4} Order Confirmation',row.excerpt,'Subtotal 4.01','Freight 2.00','Handling 1.00',shipping,closing].join('\r\n');
const cite=(original:string,quote=closing,description='Total before tax',amount='7.01')=>({description,amount,offset:original.indexOf(quote),quote});
const shippingCitation=cite(text,shipping,'Shipping Total','2.00');
const request={mode:'revise_evidence',attachmentId:'00000000-0000-4000-8000-000000000001',expectedVersion:1,additions:[cite(text)]};

test('strict request permits additions only, with version, original attachment and exact citation',()=>{
  expect(vendorPurchasingRequestSchema.parse(request)).toEqual(request);
  for (const patch of [{expectedVersion:0},{attachmentId:'other'},{changes:{}},{additions:[]},{additions:[{...cite(text),offset:-1}]},
    {additions:[{...cite(text),amount:null}]},{additions:[{...cite(text),role:'total'}]}]) {
    expect(vendorPurchasingRequestSchema.safeParse({...request,...patch}).success).toBe(false);
  }
});

test('appends grounded amounts independently without importing staff edits or altering source',()=>{
  const prior={description:'Merchandise subtotal',amount:'4.01'};
  const effective={...source,otherSourceValues:[prior],tax:'9.99'};
  const added=[{description:'Shipping Total',amount:'2.00'},{description:'Total before tax',amount:'7.01'}];
  expect(revise(source,effective,text,[shippingCitation,cite(text)])).toEqual({sourceOtherSourceValues:added,effectiveOtherSourceValues:[prior,...added]});
  expect(source.otherSourceValues).toBeUndefined();
  expect(effective.otherSourceValues).toEqual([prior]);
  const flat=text.replace(/\r\n/g,' ');
  expect(revise(source,effective,flat,[cite(flat)])).not.toBeNull();
});

test.each([
  ['Grand total $7.01','Grand total $7.01'], ['Not Total before tax $7.01','Total before tax $7.01'],
  ['Total before tax\r\n$7.01','Total before tax\r\n$7.01'],['Total before tax\f$7.01','Total before tax\f$7.01'],
  ['Total before tax [PDF page 2] $7.01','Total before tax [PDF page 2] $7.01'],
  ['Total before tax Tax $7.01','Total before tax Tax $7.01'],['Total before tax $7.01%','Total before tax $7.01'],
  ['Total before tax $7.01 per sheet','Total before tax $7.01'],['Total before tax $7.019','Total before tax $7.01'],
  [closing+'\n'+closing,closing],[closing+'\nTOTAL BEFORE TAX: $1.00',closing],
  [closing+'\nTOTAL BEFORE TAX: -$7.01',closing],['Option 2 '+closing,closing],
])('rejects ambiguous or reinterpreted span %j',(printed,quote)=>{
  expect(revise(source,source,printed,[cite(printed,quote)])).toBeNull();
});

test('rejects offset, spelling, math, staff-only proof, item excerpts, and duplicate additions atomically',()=>{
  const a=cite(text);
  for (const bad of [{...a,offset:a.offset-1},{...a,quote:closing.toUpperCase()},{...a,description:'Merchandise subtotal'},
    {...a,amount:'7.010'},{...a,amount:'$4.01'},shippingCitation]) expect(revise(source,source,text,[shippingCitation,bad])).toBeNull();
  for (const patch of [{freight:null},{freight:'0'},{subtotal:'4.00'}, {otherCharges:[]},{lines:[{...row,lineTotal:'3.99'}]},
    {lines:[{...row,excerpt:`${row.excerpt}\n${closing}`}]},{otherSourceValues:[{description:'TOTAL BEFORE TAX:',amount:'7.01'}]}]) {
    expect(revise({...source,...patch},source,text,[a])).toBeNull();
  }
  expect(revise(source,source,text.replace('Freight 2.00','Freight 2.01'),[shippingCitation])).toBeNull();
});
import { purchasingCorrectionSupported, readablePdfDiscrepancy } from '../services/assistant/vendorPurchasingPreparation';

test('before-tax and merchandise checkpoints cannot supply the final payable amount',()=>{
  for(const statement of ['Pre-tax total 212.00','Before tax total 212.00','Merchandise total 212.00']) expect(purchasingCorrectionSupported({header:{total:'212.00'}},statement)).toBe(false);
});
test('readable shipping and final totals on partial PDFs cannot be attested away',()=>{
  const financials={freight:'0', total:'10'} as Evidence;
  for(const text of ['Total $17.00','Shipping $2.00']) expect(readablePdfDiscrepancy(financials,text)).toMatch(/differs/);
  expect(readablePdfDiscrepancy(financials,'Merchandise total $17.00')).toBeNull();
});
