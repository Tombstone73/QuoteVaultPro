import { purchasingMaterialCandidate, resolvePurchasingReview, type Catalog, type Evidence, type Selections } from "../services/assistant/vendorPurchasingPreparation";

type Material = Awaited<ReturnType<Catalog["materials"]>>[number];
const roll: Material = { id:"m", name:"Film", sku:"film", vendorSku:"F", preferredVendorId:'v', type:"roll", materialForm:"roll", purchaseUnit:"roll", inventoryUnit:"each", conversion:"1", width:"54.00", rollLengthFt:"150.00" };
const size = "54 inches x 50 yards";
async function review(printed:string, unit:string|null="item", description="Film", material:Partial<Material>={}, selections:Selections={materials:{}}, more:Material[]=[], cite=false) {
  const e:Evidence = { documentTitle:"Estimate", invoiceRef:null, poNumber:null, vendorName:"Mill", documentDate:"2026-12-02", currency:"USD", tax:"0", freight:"0", subtotal:"20", total:"20", otherCharges:[],
    lines:[{ description, vendorSku:"F", quantity:"2", unitCost:"10.00", lineTotal:"20", unit, excerpt:`F Film; ${printed}; 2 ${unit} @ 10.00 = 20` }] };
  return resolvePurchasingReview("org", e, {target:"draft", ...selections}, {
    currency:async()=>"USD", vendors:async()=>[{id:"v",name:"Mill"}], materials:async()=>[{...roll,...material},...more], orders:async()=>[],
  },'original',e.currency,false,e.lines[0]!.excerpt,cite ? [{lineIndex:0,materialId:'m',sourceAttachmentId:'original',purchaseUnit:'roll',quantity:'2',unitCost:'10.00',references:[{quote:e.lines[0]!.excerpt}]}] : []);
}

describe("source roll packaging and native dimensions",()=>{
  it.each([[size,"item"],["54\" \u00d7 150'","ea"],["4.5 ft by 1800 in","each"],["1.50 yards x 150.000 feet","item"]])("accepts exactly %s per %s without changing quantities or costs",async (dimensions,unit)=>{
    const printed=`${dimensions}; 1 roll per ${unit}`;
    expect(await review(printed,unit)).toMatchObject({target:null,semanticUnitEvidence:[],unitQuestions:[{canConfirm:true}]});
    const result=await review(printed,unit,'Film',{},{materials:{}},[],true);
    expect(result.semanticUnitEvidence).toHaveLength(1);
    expect(result.blockers).toEqual([]);
    expect(result.target).toMatchObject({kind:"draft",data:{lineItems:[{quantityOrdered:"2",unitCost:"10.00"}]}});
  });
  it.each(["roll cutter", "2 rolls", "1 roll per item; box of 6", "one roll per carton", "1 roll per item; 2-roll", "one roll; multi-pack", "not one roll", "1/1 roll", "", "rolls", "roll"])('does not infer singleton packaging from "%s"',async pack=>{
    expect((await review(`${size}; ${pack}`)).target).toBeNull();
  });
  it.each(["54 x 150", "54 inches", "54 x 50 yd", "54 cm x 50 m", "50 yards x 54 inches", "54 in x 50.000000000000001 yd", "about 54 in x 150 ft", `${size} x 2`, `${size}; 10 cm`, "54-60 in x 150 ft"])('blocks unsupported or conflicting sizes for an explicit roll: %s',async dims=>{
    expect((await review(dims,"roll")).target).toBeNull();
  });
  it.each([{width:null},{rollLengthFt:null},{width:"60"},{materialForm:null},{type:"sheet"},{purchaseUnit:"sheet"}])("requires compatible native configuration %o",async native=>{
    expect((await review(`${size}; single roll`,"item","Film",native)).target).toBeNull();
  });
  it.each([null,"box","ft","sheet"])('does not reinterpret purchasing unit %s',async unit=>{
    expect((await review(`${size}; single roll`,unit)).target).toBeNull();
  });
  it("does not prefer an extracted description over a contradictory printed line, or vice versa",async()=>{
    for (const [printed,desc] of [[size,"54 in x 30 ft"],["54 in x 30 ft",size],["2 rolls",size]]) {
      expect((await review(`${printed}; one roll`,"roll",`Film ${desc}`)).target).toBeNull();
    }
  });
  it("requires printed dimensions for equivalence but not for a plain native roll line",async()=>{
    expect((await review("single roll","item",`Film ${size}`)).target).toBeNull();
    expect((await review("Film","roll")).blockers).toEqual([]);
  });
  it("offers a lone alternate-vendor identifier without selecting it, with a stable fresh-lookup label",async()=>{
    const row:Material={...roll,preferredVendorId:"other",skuMatch:"other_vendor_candidate"};
    const result=await review(`${size}; single roll`,"item","Film",row);
    expect(result.target).toBeNull(); expect(result.missingMaterialLines).toEqual([]);
    const fresh=purchasingMaterialCandidate({description:"Film",vendorSku:"F",quantity:"2",unit:"item",unitCost:"10.00",lineTotal:"20",excerpt:`F Film; ${size}; single roll; Qty 2 @ 10.00 = 20`},{...row,skuMatch:undefined},"v");
    expect(fresh.label).toMatch(/different preferred vendor/);
    expect(result.materialChoices).toEqual([{lineIndex:0,candidates:[fresh]}]);
    const selected=await review(`${size}; single roll`,"item","Film",row,{materials:{0:row.id}});
    expect(selected.target).toBeNull(); expect(selected.unitQuestions).toHaveLength(1);
  });
  it("dismissal hides the row without implicitly selecting the remaining option",async()=>{
    const result=await review(size,"roll","Film",roll,{materials:{},dismissedMaterials:{0:["m"]}},[{...roll,id:"remaining"}]);
    expect(result.target).toBeNull(); expect(result.dismissedMaterials).toEqual({0:["m"]});
    expect(result.materialChoices).toMatchObject([{lineIndex:0,candidates:[{materialId:"remaining"}]}]);
  });
  it("selection never overrides a source-unit mismatch or a contradictory native width",async()=>{
    const selection={materials:{0:roll.id}};
    const unit=await review(size,"box","Film",roll,selection);
    expect(unit.target).toBeNull(); expect(unit.blockers.join(" ")).toMatch(/packaging/);
    for(const nativeUnit of ["roll","item"]) {
      const mismatch=await review(`${size}; single roll`,"item","Film",{...roll,width:"60",purchaseUnit:nativeUnit},selection);
      expect(mismatch.target).toBeNull(); expect(mismatch.materialChoices[0]?.candidates[0]?.dimensionConflict).toBe(true);
    }
  });
});
