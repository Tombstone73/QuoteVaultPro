import { describe, expect, it } from '@jest/globals';
import { confirmPurchasingUnit, correctPurchasingReview, resolvePurchasingReview, type Catalog, type Evidence, type ModelProposal, type Selections } from '../services/assistant/vendorPurchasingPreparation';

type Material = Awaited<ReturnType<Catalog['materials']>>[number];
const stock: Material = {id:'m',name:'Film',sku:'A',vendorSku:'V',purchaseUnit:'ea',conversion:'1.000000',materialForm:'roll',type:'roll',inventoryUnit:'each',width:'54',rollLengthFt:'150'};
const line = {description:'Film',vendorSku:'V',quantity:'2',unit:'item',unitCost:'5',lineTotal:'10',excerpt:'V Film 54 in x 150 ft; 2 item @ 5 = 10'};
const source:Evidence = {documentTitle:'Estimate',vendorName:'Mill',documentDate:'2026-12-02',invoiceRef:null,poNumber:null,currency:'USD',tax:'0',freight:'0',subtotal:'10',total:'10',otherCharges:[],lines:[line]};
const selected:Selections = {materials:{0:'m'},target:'draft'};
const answer = {nativePoUnit:'each',rollsPerItem:1,inventoryUnitsPerPurchaseUnit:'1'} as const;

function resolve(material:Partial<Material>={}, s=selected, evidence=source, attachment='original', originalText?:string, extra:Material[]=[], proposals:ModelProposal[]=[]) {
  return resolvePurchasingReview('org',evidence,s,{currency:async()=>'USD',vendors:async()=>[{id:'v',name:'Mill'}],materials:async(_o,_v,_sku,_d,choice)=>[{...stock,...material},...(choice?[]:extra)],orders:async()=>[]},attachment,evidence.currency,false,originalText,proposals);
}

describe('source-backed unit interpretation',()=>{
  const native={preferredVendorId:'v',inventoryUnit:'square_foot',conversion:'675'};
  const propose=(purchaseUnit:string,refs:string[]=line.excerpt.split('; ')):ModelProposal=>({purchaseUnit,lineIndex:0,materialId:'m',sourceAttachmentId:'original',quantity:'2',unitCost:'5',references:refs.map(quote=>({quote}))});
  it('cannot book one 200 mL drum as one native milliliter',async()=>{
    const excerpt='V Ink liquid; contains 200 milliliter; 1 drum @ 5 = 5';
    const e={...source,total:'5',subtotal:'5',lines:[{...line,unit:'drum',quantity:'1',lineTotal:'5',description:'Ink liquid; contains 200 milliliter',excerpt}]};
    const p={...propose('milliliter',['V',excerpt.slice(2)]),quantity:'1'};
    const m={...native,type:'liquid',materialForm:'liquid',inventoryUnit:'milliliter',purchaseUnit:'milliliter',conversion:'1'};
    expect(await resolve(m,selected,e,'original',excerpt,[],[p])).toMatchObject({target:null,semanticUnitEvidence:[],unitQuestions:[{canConfirm:false}]});
  });
  it.each(['drum | 200 milliliter','drum sample size: 200 milliliter'])('requires a staff unit decision for capacity co-occurrence: %s',async capacity=>{
    const description=`Ink ${capacity}`, excerpt=`V ${description}; 2 drum @ 5 = 10`;
    const e={...source,lines:[{...line,unit:'drum',description,excerpt}]};
    const native={preferredVendorId:'v',type:'liquid',materialForm:'liquid',inventoryUnit:'milliliter',purchaseUnit:'case',conversion:'200'};
    const refs=['V',description,capacity,'2 drum @ 5 = 10'];
    const p={...propose('case',refs),unitBasis:{purchaseUnitsPerItem:1 as const,inventoryUnit:'milliliter',inventoryUnitsPerPurchaseUnit:'200',capacityQuote:capacity}};
    const unresolved=await resolve(native,selected,e,'original',excerpt,[],[p]);
    expect(unresolved).toMatchObject({target:null,semanticUnitEvidence:[],unitQuestions:[{canConfirm:true}]});
    const staff=confirmPurchasingUnit(unresolved.unitQuestions[0]!,{nativePoUnit:'case',purchaseUnitsPerItem:1,inventoryUnitsPerPurchaseUnit:'200'});
    expect((await resolve(native,{...selected,unitEvidence:{0:staff}},e,'original',excerpt,[],[p])).target).toMatchObject({kind:'draft',data:{lineItems:[{quantityOrdered:'2',unitCost:'5'}]}});
    for(const changes of [{conversion:'20'},{inventoryUnit:'liter'}]) expect((await resolve({...native,...changes},selected,e,'original',excerpt,[],[p])).target).toBeNull();
    expect((await resolve(native,selected,e,'original',excerpt,[],[{...p,unitBasis:{...p.unitBasis,capacityQuote:'2 drum @ 5 = 10'}}])).target).toBeNull();
  });
  it('rejects an uncited 75 ft/item limit despite 75 also being the printed price',async()=>{
    const excerpt='V Film 54 in x 150 ft; 2 item @ 75 = 150';
    const e={...source,subtotal:'150',total:'150',lines:[{...line,unitCost:'75',lineTotal:'150',excerpt}]};
    const proposals=[{...propose('roll',excerpt.split('; ')),unitCost:'75'}], m={...native,purchaseUnit:'roll'};
    const check=(text:string,s=selected)=>resolve(m,s,e,'original',text,[],proposals);
    expect((await check(`${excerpt}\nSupply 50 yd per item.`)).semanticUnitEvidence).toHaveLength(1);
    const baseline=await resolve(m,selected,e,'original',excerpt);
    const saved=confirmPurchasingUnit(baseline.unitQuestions[0]!,{purchaseUnitsPerItem:1,nativePoUnit:'roll',inventoryUnitsPerPurchaseUnit:'675'});
    for(const s of [selected,{...selected,unitEvidence:{0:saved}}]) {
      expect(await check(`${excerpt}\nSupply 75 ft per item.`,s)).toMatchObject({target:null,semanticUnitEvidence:[],unitQuestions:[{canConfirm:false}]});
    }
  });
  it.each(['each','roll'])('removes only the redundant packaging question for a configured %s',async purchaseUnit=>{
    const m={...native,purchaseUnit};
    const before=await resolve(m,selected,source,'original',line.excerpt);
    expect(before.target).toBeNull(); expect(before.unitQuestions).toHaveLength(1);
    const after=await resolve(m,selected,source,'original',`Ship to our receiving department\n${line.excerpt}\nTotal 10`,[],[propose(purchaseUnit)]);
    expect(after.blockers).toEqual([]); expect(after.unitQuestions).toEqual([]);
    expect(after.target).toMatchObject({kind:'draft',data:{lineItems:[{materialId:'m',quantityOrdered:'2',unitCost:'5',vendorSku:'V'}]}});
    expect(after.semanticUnitEvidence).toMatchObject([{lineIndex:0,materialId:'m',sourceAttachmentId:'original',references:propose(purchaseUnit).references}]);
    expect(after.matches.join(' ')).toContain(`native PO unit ${purchaseUnit}; 675 square_foot`);
  });
  it('binds a detached size reference to the same SKU and reads uncited contradictory rows',async()=>{
    const excerpt='V Film; 2 item @ 5 = 10', e={...source,lines:[{...line,excerpt}]};
    const ref='V 54 in x 150 ft';
    const p=propose('ea',[...excerpt.split('; '),ref]);
    const result=(text:string)=>resolve(native,selected,e,'original',text,[],[p]);
    expect((await result(`${excerpt}\nDelivery dock details\n${ref}`)).target?.kind).toBe('draft');
    for(const text of [`${excerpt}\nOTHER 54 in x 150 ft`,`${excerpt}\n${ref}\nV 40 in x 100 ft`,`${excerpt}\n${ref}\nPackaging: 2 rolls per item`]) expect((await result(text)).target).toBeNull();
  });
  it.each(['12 sheets per carton','6 sheets per carton','not 12 sheets per carton','12 sheets per carton or 6 sheets per carton'])('compares printed package contents to native conversion: %s',async contents=>{
    const row={...line,unit:'carton',excerpt:`V Film\n${contents}\n2 carton @ 5 = 10`};
    const material={...native,materialForm:'sheet',type:'sheet',purchaseUnit:'case',inventoryUnit:'sheet',conversion:'12'};
    const result=await resolve(material,selected,{...source,lines:[row]},'original',row.excerpt,[],[propose('case',row.excerpt.split('\n'))]);
    expect(!!result.target).toBe(contents==='12 sheets per carton');
  });
  it.each(['wrong price','wrong SKU','wrong file','invented citation','missing amount','hidden tail','repeated line'])('rejects %s',async failure=>{
    const p=propose('ea'); let text=line.excerpt;
    if(failure==='wrong price') p.unitCost='10';
    if(failure==='wrong SKU') p.materialId='other';
    if(failure==='wrong file') p.sourceAttachmentId='other';
    if(failure==='invented citation') p.references[0]!.quote='Film missing';
    if(failure==='missing amount') p.references[1]!.quote='2 item';
    if(failure==='hidden tail') text+=' NOT A FULL ROLL';
    if(failure==='repeated line') text+='\n'+line.excerpt;
    expect((await resolve(native,selected,source,'original',text,[],[p])).target).toBeNull();
  });
  it('keeps a refusal ahead of automatic and saved answers even when the source and current native labels agree',async()=>{
    const row={...line,unit:'roll',excerpt:line.excerpt.replace('2 item','2 roll')};
    const m={...native,purchaseUnit:'roll'}, e={...source,lines:[row]}, proposals=[propose('roll',row.excerpt.split('; '))];
    const refusal:Selections={...selected,unitInterpretationDeclined:{0:'m'}};
    const blocked=await resolve(m,refusal,e,'original',row.excerpt,[],proposals);
    expect(blocked.target).toBeNull(); expect(blocked.unitQuestions).toHaveLength(1); expect(blocked.semanticUnitEvidence).toEqual([]);
    const saved=confirmPurchasingUnit(blocked.unitQuestions[0]!,{nativePoUnit:'roll',rollsPerItem:1,inventoryUnitsPerPurchaseUnit:'675'});
    expect((await resolve(m,{...refusal,unitEvidence:{0:saved}},e,'original',row.excerpt)).target).toBeNull();
    // Dropping the optional proposal cannot route around the saved refusal.
    expect((await resolve(m,refusal,{...source,lines:[row]},'original',row.excerpt)).target).toBeNull();
    for (const outOfScope of [{0:'other'} as Record<string,string>,{1:'m'} as Record<string,string>]) {
      expect((await resolve(m,{...selected,unitInterpretationDeclined:outOfScope},e,'original',row.excerpt,[],proposals)).semanticUnitEvidence).toHaveLength(1);
    }
  });
  it('requires unique exact SKU even after staff selection, gross capacity, dimensions and independently printed matching costs',async()=>{
    for(const m of [{...native,vendorSku:'other'},{...native,preferredVendorId:'other'},{...native,width:'48'},{...native,conversion:'604.166667'}]) {
      expect((await resolve(m,selected,source,'original',line.excerpt,[],[propose('ea')])).unitQuestions).toHaveLength(1);
    }
    expect((await resolve(native,selected,source,'original',line.excerpt,[{...stock,id:'duplicate'}],[propose('ea')])).unitQuestions).toHaveLength(1);
    for(const changes of [{lineTotal:'2'},{quantity:'5'},{unitCost:'10'},{excerpt:line.excerpt.replace('54 in x 150 ft','')},{excerpt:line.excerpt.replace('@ 5','')}]) {
      const row={...line,...changes}; expect((await resolve(native,selected,{...source,lines:[row]},'original',row.excerpt,[],[propose('ea')])).unitQuestions).toHaveLength(1);
    }
  });
  it('changes the binding fingerprint even if changed catalog terms still validate to an identical PO line',async()=>{
    const before=await resolve(native,selected,source,'original',line.excerpt,[],[propose('ea')]);
    for(const change of [{purchaseUnit:'roll'},{conversion:'150',inventoryUnit:'linear_foot'},{minimum:'2'}]) {
      const after=await resolve({...native,...change},selected,source,'original',line.excerpt,[],[propose(change.purchaseUnit ?? 'ea')]);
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
    expect((await resolve({...terms,purchaseUnit:'roll',preferredVendorId:'v'},selected,printed,'original',printed.lines[0]!.excerpt)).target).toBeNull(); // No model proposal or staff answer.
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
