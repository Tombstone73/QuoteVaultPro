import { purchasingAttestationReason, revisePurchasingEvidence as revise, vendorPurchasingRequestSchema, verifyPurchasingEvidence, type Evidence } from '../services/assistant/vendorPurchasingPreparation';

const row = { description:'Sheet', vendorSku:'A1', quantity:'3', unit:'ea', unitCost:'1.335', lineTotal:'4.0050', excerpt:'A1 Sheet 3 ea @ 1.335 = 4.0050' };
const source:Evidence = { documentTitle:'Order Confirmation', vendorName:'Example', invoiceRef:null, documentDate:null, poNumber:null, currency:null,
  subtotal:'4.01', freight:'2', tax:null, total:null, otherCharges:[{description:'Handling',amount:'1'}], lines:[row] };
const shipping='Shipping Total: $2.00', closing='Total before tax | USD $7.01';
const text=['\u{1F4C4} Order Confirmation',row.excerpt,'Subtotal 4.01','Freight 2.00','Handling 1.00',shipping,closing].join('\r\n');
const cite=(original:string,quote=closing,description='Total before tax',amount='7.01')=>({description,amount,offset:original.indexOf(quote),quote});
const shippingCitation=cite(text,shipping,'Shipping Total','2.00');
const request={mode:'revise_evidence',attachmentId:'00000000-0000-4000-8000-000000000001',expectedVersion:1,additions:[{description:'Total before tax',amount:'7.01',quote:closing}]};

test('strict request permits additions only, with version, original attachment and citation',()=>{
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
  expect(revise(source,effective,text,[shippingCitation,cite(text)])).toEqual({ok:true,resolvedAdditions:[shippingCitation,cite(text)],sourceOtherSourceValues:added,effectiveOtherSourceValues:[prior,...added]});
  expect(source.otherSourceValues).toBeUndefined();
  expect(effective.otherSourceValues).toEqual([prior]);
  const flat=text.replace(/\r\n/g,' ');
  expect(revise(source,effective,flat,[cite(flat)]).ok).toBe(true);
});

test('resolves horizontal layout and case against original text, without trusting a caller offset',()=>{
  const printed='Total\u00a0before\ttax | USD $ 7.01';
  const original=text.replace(closing,printed);
  const addition={description:'TOTAL BEFORE TAX:',amount:'$7.01',quote:'total before tax: USD $7.01'};
  expect(vendorPurchasingRequestSchema.safeParse({...request,additions:[addition]}).success).toBe(true);
  for(const input of [addition,{...addition,offset:0}]) {
    expect(revise(source,source,original,[input])).toMatchObject({ok:true,resolvedAdditions:[{amount:'7.01',quote:printed,offset:original.indexOf(printed)}]});
  }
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
  expect(revise(source,source,printed,[cite(printed,quote)])).toMatchObject({ok:false,path:expect.stringMatching(/^additions\.0\./),message:expect.any(String)});
});

test.each(['Total before tax\r\n$7.01','Total\nbefore tax $6.00','Total before tax:\fUSD $7.01'])('a split second copy prevents unique binding even at the exact first offset: %j',copy=>{
  expect(revise(source,source,text+'\n'+copy,[cite(text)])).toMatchObject({ok:false,reason:'citation_ambiguous',path:'additions.0.quote'});
});

test('resolved original fields pass the unchanged downstream transcription and financial checks',()=>{
  const e={...source,freight:'2.00',otherCharges:[{description:'Handling',amount:'1.00'}]};
  const printed='TOTAL\tBEFORE TAX: USD $ 7.01';
  const original='Example\n'+text.replace(closing,printed);
  const revised=revise(e,e,original,[{description:'Total before tax',amount:'7.01',quote:closing}]);
  expect(revised.ok).toBe(true);
  if (!revised.ok) throw new Error(revised.message);
  const updated={...e,otherSourceValues:revised.sourceOtherSourceValues};
  expect(verifyPurchasingEvidence(updated,original)).toBe(true);
  expect(purchasingAttestationReason(updated,original,true)).toBeNull();
  expect(purchasingAttestationReason(updated,original+'\nTax $7.01',true)).not.toBeNull();
});

test('rejects spelling, math, staff-only proof, item excerpts, and duplicate additions atomically',()=>{
  const a=cite(text);
  for (const [bad,reason,path] of [ [{...a,quote:'Total before tax USD $4.01'},'citation_mismatch','quote'],[{...a,description:'Merchandise subtotal'},'citation_not_found','quote'],
    [{...a,quote:'Total:before=tax | USD $7.01'},'citation_mismatch','quote'],
    [{...a,amount:'7.010'},'amount_mismatch','amount'],[{...a,amount:'$4.01'},'amount_mismatch','amount'],[shippingCitation,'checkpoint_already_recorded','description']] as const) {
    expect(revise(source,source,text,[shippingCitation,bad])).toMatchObject({ok:false,reason,path:`additions.1.${path}`});
  }
  for (const patch of [{freight:null},{freight:'0'},{subtotal:'4.00'}, {otherCharges:[]},{lines:[{...row,lineTotal:'3.99'}]},
    {lines:[{...row,excerpt:`${row.excerpt}\n${closing}`}]},{otherSourceValues:[{description:'TOTAL BEFORE TAX:',amount:'7.01'}]}]) {
    expect(revise({...source,...patch},source,text,[a]).ok).toBe(false);
  }
  expect(revise(source,source,text.replace('Freight 2.00','Freight 2.01'),[shippingCitation])).toMatchObject({ok:false,reason:'source_conflict'});
});
import { readablePdfDiscrepancy } from '../services/assistant/vendorPurchasingPreparation';

test('readable shipping and final totals on partial PDFs cannot be attested away',()=>{
  const financials={freight:'0', total:'10'} as Evidence;
  for(const text of ['Total $17.00','Shipping $2.00']) expect(readablePdfDiscrepancy(financials,text)).toMatch(/differs/);
  expect(readablePdfDiscrepancy(financials,'Merchandise total $17.00')).toBeNull();
});
