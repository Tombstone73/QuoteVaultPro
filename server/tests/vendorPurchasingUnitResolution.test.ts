import { describe, expect, it } from '@jest/globals';
import { confirmPurchasingUnit, correctPurchasingReview, resolvePurchasingReview, type Catalog, type Evidence, type Selections } from '../services/assistant/vendorPurchasingPreparation';

type Material = Awaited<ReturnType<Catalog['materials']>>[number];
const stock: Material = {id:'m',name:'Film',sku:'A',vendorSku:'V',purchaseUnit:'ea',conversion:'1.000000',materialForm:'roll',type:'roll',inventoryUnit:'each',width:'54',rollLengthFt:'150'};
const line = {description:'Film',vendorSku:'V',quantity:'2',unit:'item',unitCost:'5',lineTotal:'10',excerpt:'V Film 54 in x 150 ft; 2 item @ 5 = 10'};
const source:Evidence = {documentTitle:'Estimate',vendorName:'Mill',documentDate:'2026-12-02',invoiceRef:null,poNumber:null,currency:'USD',tax:'0',freight:'0',subtotal:'10',total:'10',otherCharges:[],lines:[line]};
const selected:Selections = {materials:{0:'m'},target:'draft'};
const answer = {nativePoUnit:'each',rollsPerItem:1,inventoryUnitsPerPurchaseUnit:'1'} as const;

function resolve(material:Partial<Material>={}, s=selected, evidence=source, attachment='original') {
  return resolvePurchasingReview('org',evidence,s,{currency:async()=>'USD',vendors:async()=>[{id:'v',name:'Mill'}],materials:async()=>[{...stock,...material}],orders:async()=>[]},attachment);
}

describe('line-scoped staff unit evidence',()=>{
  it.each(['ea','roll'] as const)('uses configured label %s; no numeric or source edits',async raw=>{
    const r=await resolve({purchaseUnit:raw}); const [q]=r.unitQuestions;
    expect(r.target).toBeNull(); expect(q).toMatchObject({lineIndex:0,materialId:'m',supplierUnit:'item',purchaseUnit:raw,materialForm:'roll',inventoryUnit:'each',canConfirm:true});
    const label=raw==='ea'?'each':'roll';
    const evidence=confirmPurchasingUnit(q!,{...answer,nativePoUnit:label});
    const result=await resolve({purchaseUnit:raw},{...selected,unitEvidence:{0:evidence}});
    expect(result.blockers).toEqual([]); expect(result.unitQuestions).toEqual([]);
    expect(result.target).toMatchObject({kind:'draft',data:{lineItems:[{quantityOrdered:'2',unitCost:'5'}]}});
    expect(source.lines[0]!.unit).toBe('item');
  });
  it.each([{conversion:null},{conversion:'0'},{purchaseUnit:null},{inventoryUnit:null},{materialForm:null},{conversion:'3'},{materialForm:'sheet'},{width:'60'}])('does not infer or override %o',async bad=>{
    const {target,unitQuestions:[q]}=await resolve(bad);
    expect(target).toBeNull(); expect(q?.canConfirm).toBe(false); expect(()=>confirmPurchasingUnit(q!,answer)).toThrow();
  });
  it.each(['box of six','2-roll pack','1 roll per carton','1 roll per 2 items','three rolls'])('does not confirm packaging conflict %s',async pack=>{
    const r=await resolve({},selected,{...source,lines:[{...line,excerpt:line.excerpt+'; '+pack}]});
    expect(r.target).toBeNull(); expect(r.unitQuestions[0]?.canConfirm).toBe(false);
  });
  it('compares supplied count, normalized PO label, and exact configured decimal',async()=>{
    const {unitQuestions:[q]}=await resolve({inventoryUnit:'linear_foot',conversion:'150.000000'});
    expect(()=>confirmPurchasingUnit(q!,{...answer,inventoryUnitsPerPurchaseUnit:'150'})).not.toThrow();
    for(const invalid of [{...answer,nativePoUnit:'roll'},{...answer,rollsPerItem:2},answer,{...answer,inventoryUnitsPerPurchaseUnit:'150.0000001'}]) {
      expect(()=>confirmPurchasingUnit(q!,invalid as typeof answer)).toThrow();
    }
  });
  it.each([['square_foot','604.166667','675'],['linear_foot','145','150']])('requires gross %s per roll, unaffected by production waste',async(inventoryUnit,usable,gross)=>{
    const terms={inventoryUnit,edgeWasteInPerSide:'2',leadWasteFt:'1',tailWasteFt:'4',conversion:gross};
    const {unitQuestions:[q],reviewedMaterials}=await resolve(terms);
    expect(reviewedMaterials[0]?.inventoryUnit).toBe(inventoryUnit);
    expect(confirmPurchasingUnit(q!,{...answer,inventoryUnitsPerPurchaseUnit:gross})).toMatchObject({inventoryUnitsPerPurchaseUnit:gross});
    const {unitQuestions:[bad]}=await resolve({...terms,conversion:usable});
    expect(bad?.canConfirm).toBe(false);
    const printed={...source,lines:[{...line,excerpt:line.excerpt+'; 1 roll per item'}]};
    expect((await resolve({...terms,purchaseUnit:'roll'},selected,printed)).target).toMatchObject({kind:'draft'});
    expect((await resolve({...terms,purchaseUnit:'roll',conversion:usable},selected,printed)).target).toBeNull();
  });
  it('requires a known raw inventory basis even with exactly matching PO labels',async()=>{
    const rollLine={...source,lines:[{...line,unit:'roll'}]};
    for(const inventoryUnit of [null,'not-a-unit']) expect((await resolve({purchaseUnit:'roll',inventoryUnit},selected,rollLine)).target).toBeNull();
    expect((await resolve({purchaseUnit:'roll',inventoryUnit:'ea'},selected,rollLine)).reviewedMaterials[0]?.inventoryUnit).toBe('ea');
  });
  it('invalidates evidence across material, source, line, catalog facts and corrections',async()=>{
    const {unitQuestions:[q]}=await resolve(); const saved=confirmPurchasingUnit(q!,answer);
    const s={...selected,unitEvidence:{0:saved}};
    expect((await resolve({},s,source,'replacement')).target).toBeNull();
    for(const changed of [{id:'different'},{width:'52'},{inventoryUnit:'linear_foot'},{purchaseUnit:'each'}]) expect((await resolve(changed,s)).target).toBeNull();
    expect((await resolve({},s,{...source,lines:[{...line,excerpt:line.excerpt+' (revised)'}]})).target).toBeNull();
    const twice=await resolve({},{...s,unitEvidence:{0:saved,1:saved}},{...source,lines:[line,line],subtotal:'20',total:'20'});
    expect(twice.unitQuestions.map(q=>q.lineIndex)).toEqual([1]);
    expect(correctPurchasingReview(source,s,{lines:[{index:0,changes:{quantity:'3'}}]}).selections.unitEvidence).toEqual({});
    expect(correctPurchasingReview(source,s,{header:{tax:'1'}}).selections.unitEvidence).toEqual({0:saved});
  });
});
