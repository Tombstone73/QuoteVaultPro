import { describe, expect, it } from '@jest/globals';
import { confirmPurchasingUnit, correctPurchasingReview, resolvePurchasingReview, type Catalog, type Evidence, type Selections } from '../services/assistant/vendorPurchasingPreparation';

type Material = Awaited<ReturnType<Catalog['materials']>>[number];
const stock: Material = {id:'m',name:'Film',sku:'A',vendorSku:'V',purchaseUnit:'ea',conversion:'1.000000',materialForm:'roll',type:'roll',inventoryUnit:'each',width:'54',rollLengthFt:'150'};
const line = {description:'Film',vendorSku:'V',quantity:'2',unit:'item',unitCost:'5',lineTotal:'10',excerpt:'V Film 54 in x 150 ft; 2 item @ 5 = 10'};
const source:Evidence = {documentTitle:'Estimate',vendorName:'Mill',documentDate:'2026-12-02',invoiceRef:null,poNumber:null,currency:'USD',tax:'0',freight:'0',subtotal:'10',total:'10',otherCharges:[],lines:[line]};
const selected:Selections = {materials:{0:'m'},target:'draft'};
const answer = {nativePoUnit:'each',rollsPerItem:1,inventoryUnitsPerPurchaseUnit:'1'} as const;

function resolve(material:Partial<Material>={}, s=selected, evidence=source, attachment='original', originalText?:string, extra:Material[]=[]) {
  return resolvePurchasingReview('org',evidence,s,{currency:async()=>'USD',vendors:async()=>[{id:'v',name:'Mill'}],materials:async(_o,_v,_sku,_d,choice)=>[{...stock,...material},...(choice?[]:extra)],orders:async()=>[]},attachment,evidence.currency,false,originalText);
}

describe('source-backed unit interpretation',()=>{
  const native={preferredVendorId:'v',inventoryUnit:'square_foot',conversion:'675'};
  const proposed=(row:typeof line):Evidence=>({...source,lines:[{...row,unitInterpretation:{meaning:'one_full_roll_per_supplier_unit',sourceQuote:row.excerpt}}]});
  it.each(['each','roll'])('removes only the redundant packaging question for a configured %s',async purchaseUnit=>{
    const m={...native,purchaseUnit};
    const before=await resolve(m,selected,source,'original',line.excerpt);
    expect(before.target).toBeNull(); expect(before.unitQuestions).toHaveLength(1);
    const after=await resolve(m,selected,proposed(line),'original',`Estimate\n${line.excerpt}\nTotal 10`);
    expect(after.blockers).toEqual([]); expect(after.unitQuestions).toEqual([]);
    expect(after.target).toMatchObject({kind:'draft',data:{lineItems:[{materialId:'m',quantityOrdered:'2',unitCost:'5',vendorSku:'V'}]}});
    expect(after.semanticUnitEvidence).toEqual([{lineIndex:0,materialId:'m',factsFingerprint:expect.any(String)}]);
    expect(after.matches.join(' ')).toContain(`native PO unit ${purchaseUnit}; 675 square_foot`);
  });
  it.each(['reel','bobina'])('uses the printed single-roll relationship for supplier term %s',async unit=>{
    const row={...line,unit,excerpt:line.excerpt.replace('2 item',`one full roll per ${unit}; 2 ${unit}`)};
    expect((await resolve(native,selected,proposed(row),'original',row.excerpt)).semanticUnitEvidence).toHaveLength(1);
    const unknown={...line,unit,excerpt:line.excerpt.replace('2 item',`2 ${unit}`)};
    expect((await resolve(native,selected,proposed(unknown),'original',unknown.excerpt)).unitQuestions).toHaveLength(1);
  });
  it('requires an original complete unique row, not a copied substring or a fabricated quote',async()=>{
    const e=proposed(line);
    for(const text of [undefined,'unrelated',line.excerpt+'; cut length',line.excerpt+'\n'+line.excerpt]) {
      expect((await resolve(native,selected,e,'original',text)).unitQuestions).toHaveLength(1);
    }
    e.lines[0]!.unitInterpretation!.sourceQuote+='; one roll';
    expect((await resolve(native,selected,e,'original',line.excerpt)).target).toBeNull();
    expect(correctPurchasingReview(e,selected,{lines:[{index:0,changes:{unit:'roll'}}]}).effective.lines[0]!.unitInterpretation).toBeUndefined();
  });
  it.each(['a pair','half','two spindles','2-roll pack','cut to order','1/4 remaining'])('does not discard source qualifier %s',async qualifier=>{
    const row={...line,excerpt:line.excerpt+'; '+qualifier};
    expect((await resolve(native,selected,proposed(row),'original',row.excerpt)).unitQuestions).toHaveLength(1);
  });
  it.each(['Packaging: 2 rolls per item','Partial roll unless otherwise noted','Only the uncut balance ships','1/2'])('does not ignore a separate contract row: %s',async terms=>{
    for (const text of [`${terms}\n${line.excerpt}`,`${line.excerpt}\n${terms}`]) {
      const review=await resolve(native,selected,proposed(line),'original',text);
      expect(review.target).toBeNull(); expect(review.unitQuestions).toHaveLength(1); expect(review.semanticUnitEvidence).toEqual([]);
    }
  });
  it.each(['single roll','1 roll per item','one full roll for each item'])('requires whole-document proof for printed %s without an optional proposal',async assertion=>{
    const row={...line,excerpt:`${line.excerpt}; ${assertion}`}, e={...source,lines:[row]};
    for (const purchaseUnit of ['roll','each']) {
      const m={...native,purchaseUnit};
      expect((await resolve(m,selected,e,'original',row.excerpt)).semanticUnitEvidence).toHaveLength(1);
      for (const original of [undefined,`${row.excerpt}\npartial rolls only`]) {
        const result=await resolve(m,selected,e,'original',original);
        expect(result.target).toBeNull(); expect(result.semanticUnitEvidence).toEqual([]); expect(result.unitQuestions).toHaveLength(1);
      }
    }
  });
  it('keeps a refusal ahead of automatic and saved answers even when the source and current native labels agree',async()=>{
    const row={...line,unit:'roll',excerpt:line.excerpt.replace('2 item','2 roll')};
    const m={...native,purchaseUnit:'roll'}, e=proposed(row);
    const refusal:Selections={...selected,unitInterpretationDeclined:{0:'m'}};
    const blocked=await resolve(m,refusal,e,'original',row.excerpt);
    expect(blocked.target).toBeNull(); expect(blocked.unitQuestions).toHaveLength(1); expect(blocked.semanticUnitEvidence).toEqual([]);
    const saved=confirmPurchasingUnit(blocked.unitQuestions[0]!,{nativePoUnit:'roll',rollsPerItem:1,inventoryUnitsPerPurchaseUnit:'675'});
    expect((await resolve(m,{...refusal,unitEvidence:{0:saved}},e,'original',row.excerpt)).target).toBeNull();
    // Dropping the optional proposal cannot route around the saved refusal.
    expect((await resolve(m,refusal,{...source,lines:[row]},'original',row.excerpt)).target).toBeNull();
    for (const outOfScope of [{0:'other'} as Record<string,string>,{1:'m'} as Record<string,string>]) {
      expect((await resolve(m,{...selected,unitInterpretationDeclined:outOfScope},e,'original',row.excerpt)).semanticUnitEvidence).toHaveLength(1);
    }
  });
  it('requires unique exact SKU even after staff selection, gross capacity, dimensions and independently printed matching costs',async()=>{
    for(const m of [{...native,vendorSku:'other'},{...native,preferredVendorId:'other'},{...native,width:'48'},{...native,conversion:'604.166667'}]) {
      expect((await resolve(m,selected,proposed(line),'original',line.excerpt)).unitQuestions).toHaveLength(1);
    }
    expect((await resolve(native,selected,proposed(line),'original',line.excerpt,[{...stock,id:'duplicate'}])).unitQuestions).toHaveLength(1);
    for(const changes of [{lineTotal:'2'},{quantity:'5'},{unitCost:'10'},{excerpt:line.excerpt.replace('54 in x 150 ft','')},{excerpt:line.excerpt.replace('@ 5','')}]) {
      const row={...line,...changes}; expect((await resolve(native,selected,proposed(row),'original',row.excerpt)).unitQuestions).toHaveLength(1);
    }
  });
  it('changes the binding fingerprint even if changed catalog terms still validate to an identical PO line',async()=>{
    const e=proposed(line);
    const before=await resolve(native,selected,e,'original',line.excerpt);
    for(const change of [{purchaseUnit:'roll'},{conversion:'150',inventoryUnit:'linear_foot'},{minimum:'2'}]) {
      const after=await resolve({...native,...change},selected,e,'original',line.excerpt);
      expect(after.target).toEqual(before.target);
      expect(after.semanticUnitEvidence).toHaveLength(1);
      expect(after.semanticUnitEvidence).not.toEqual(before.semanticUnitEvidence);
    }
  });
});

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
    expect((await resolve({...terms,purchaseUnit:'roll',preferredVendorId:'v'},selected,printed,'original',printed.lines[0]!.excerpt)).target).toMatchObject({kind:'draft'});
    expect((await resolve({...terms,purchaseUnit:'roll',preferredVendorId:'v',conversion:usable},selected,printed,'original',printed.lines[0]!.excerpt)).target).toBeNull();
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
