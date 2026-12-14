import type { z } from "zod";
import type { testedProductDraftInput } from "../../services/products/testedProductDraft";

export const originalFormula = "ceil((((w + .25) * (h + .25)) * q) / 144) * p";
const editedFormula = "min(ceil(w/12)*ceil(h*q/12), ceil(h/12)*ceil(w*q/12))";
const colors = ["white","black","cherry_red","yellow","blue","green","silver"];
const colorNames = ["White","Black","Cherry Red","Yellow","Blue","Green","Silver Grey Metallic Orafol 090"];
const rates = [300,300,300,300,300,300,400];

export function originalVinylConfiguration(materialId: string) {
  const consumption = [{materialId,quantityBasis:"area_sqft",multiplier:1}];
  const input = (id:string,label:string,defaultValue:string,choices:unknown[])=>({
    id,key:id,label,type:"INPUT",kind:"question",status:"ENABLED",
    input:{type:"select",valueType:"ENUM",selectionKey:id,defaultValue,required:false},
    choices,pricingImpact:[],weightImpact:[],
  });
  const nodes = {
    laminate:input("laminate","Laminate","gloss",[{value:"gloss",label:"Gloss"},{value:"matte",label:"Matte"}]),
    contour:input("contour","Contour Cutting","yes",[{value:"no",label:"No"},{value:"yes",label:"Yes",pricingImpact:[{mode:"addPercent",basis:"base",percent:10}]}]),
    vinyl:input("vinyl","Color","white",colors.slice(0,4).map((value,i)=>({value,label:colorNames[i],inventoryConsumption:consumption}))),
    finishing:input("finishing","Weeding and Taping","no",[{value:"no",label:"No"},{value:"yes",label:"Yes",pricingImpact:[{mode:"addPercent",basis:"base",percent:25.01}]}]),
    options:{id:"options",key:"options",label:"Options",kind:"group",type:"GROUP",status:"ENABLED",input:{type:"select",required:false}},
  };
  return {schemaVersion:2,status:"ACTIVE",nodes,edges:[],rootNodeIds:Object.keys(nodes).filter(id=>id!=="options"),meta:{
    pricingFormula:originalFormula,formulaOutputMeaning:"final_price",pricingV2:{base:{perSqftCents:300,minimumChargeCents:500}},
  }};
}

export function vinylChange(productId: string,sourceTreeVersionId: string): z.infer<typeof testedProductDraftInput> {
  const one = (label:string, color:string, finishing:string, width:number, height:number, expectedTotalCents:number) =>
    ({label,width,height,quantity:1,selections:{vinyl:color,finishing},expectedTotalCents});
  return {
    productId,sourceTreeVersionId,
    candidate:{
      options:[
        {kind:"remove_input",input:"laminate"},{kind:"remove_input",input:"contour"},
        {kind:"clear_input_pricing",input:"finishing"},{kind:"set_default",input:"finishing",choice:"yes"},
        ...colors.slice(4).map((value,i)=>({kind:"add_choice" as const,input:"vinyl",choice:{value,label:colorNames[i+4]}})),
        {kind:"add_input",group:"options",input:{selectionKey:"width_roll",label:"Roll width",type:"select",required:false,
          choices:[{label:"24 inches",value:"24"},{label:"30 inches",value:"30"}]}},
      ],
      matrixUnit:"per_square_foot",
      base:{minimumChargeCents:1000},
      manualFormula:{expression:editedFormula,outputMeaning:"billable"},
      pricingMatrix:{dimensions:["vinyl","finishing"],rows:colors.flatMap((vinyl,i)=>["no","yes"].map(finishing=>({
        when:{vinyl,finishing},variables:{base_price:rates[i]+(finishing==="yes"?29:0)},
      })))},
    },
    pricingChecks:[
      one("White 12 in without finishing","white","no",12,12,1000),
      one("White 12 in with finishing","white","yes",12,12,1000),
      one("White 13 in without finishing","white","no",13,13,1200),
      one("White 13 in with finishing","white","yes",13,13,1316),
      one("Silver 13 in without finishing","silver","no",13,13,1600),
      one("Silver 13 in with finishing","silver","yes",13,13,1716),
      {label:"Cherry Red, five pieces without finishing",width:12,height:24,quantity:5,selections:{vinyl:"cherry_red",finishing:"no"},expectedTotalCents:3000},
      ...["24","30"].map(width_roll=>({label:"Silver, five pieces on "+width_roll+" in roll",width:12,height:24,quantity:5,
        selections:{vinyl:"silver",finishing:"yes",width_roll},expectedTotalCents:4290})),
    ],
  };
}

export function allMatrixChecks() {
  return colors.flatMap((vinyl,i)=>["no","yes"].map(finishing=>({
    label:vinyl+" / "+finishing,width:13,height:13,quantity:1,selections:{vinyl,finishing},
    expectedTotalCents:4*(rates[i]+(finishing==="yes"?29:0)),
  })));
}
