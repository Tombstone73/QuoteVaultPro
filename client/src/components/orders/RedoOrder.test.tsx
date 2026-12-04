import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RedoOrderAction, RedoOrderIdentification } from './RedoOrder';
import { apiFetch } from '@/lib/queryClient';
import { WorkspaceBoundary } from '@/contexts/WorkspaceContext';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const navigate=jest.fn();
jest.mock('react-router-dom',()=>({useNavigate:()=>navigate,Link:({to,children,...props}:any)=><a href={to} {...props}>{children}</a>}));
jest.mock('@/lib/queryClient',()=>({apiFetch:jest.fn()}));
jest.mock('@/hooks/useOrderFiles',()=>({useOrderFiles:()=>({data:[{id:'art-1',fileRecordId:'file-1',orderLineItemId:'line-a',role:'artwork',fileName:'Vinyl.pdf'}],isLoading:false,isError:false})}));
jest.mock('@/components/artwork/AuthenticatedArtworkThumbnail',()=>({AuthenticatedArtworkThumbnail:({fileRecordId}:any)=><span data-file-record={fileRecordId}>Artwork thumbnail</span>}));
jest.mock('@/components/AttachmentViewerDialog',()=>({AttachmentViewerDialog:({open,attachment}:any)=>open?<div role="dialog">Source preview: {attachment.fileRecordId}</div>:null}));
const source={id:'original',orderNumber:'12345',updatedAt:'2026-10-28T12:00:00.000Z',lineItems:[{id:'line-a',description:'Signs',quantity:10,updatedAt:'2026-10-28T12:00:00.000Z'},{id:'line-b',description:'Stakes',quantity:20,updatedAt:'2026-10-28T12:00:00.000Z'}]};
let root:Root,host:HTMLDivElement;
beforeEach(()=>{jest.clearAllMocks();Object.defineProperty(crypto,'randomUUID',{configurable:true,value:()=> '10000000-0000-4000-8000-000000000001'});host=document.createElement('div');document.body.appendChild(host);root=createRoot(host);});
afterEach(()=>{act(()=>root.unmount());document.body.innerHTML='';});
function render(node:React.ReactNode){act(()=>root.render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>));}
function button(text:string){return Array.from(document.querySelectorAll('button')).find(item=>item.textContent===text)!;}
function click(element:HTMLElement){act(()=>element.click());}
function set(element:HTMLInputElement|HTMLSelectElement,value:string){act(()=>{const prototype=element.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(element,value);element.dispatchEvent(new Event(element.tagName==='SELECT'?'change':'input',{bubbles:true}));});}
function fill(){
 click(button('Create Redo Order'));
 click(document.querySelector('fieldset input[type=checkbox]')!);
 const qty=document.querySelector('[aria-label="Replacement quantity: Signs"]') as HTMLInputElement;
 expect(qty.value).toBe('');set(qty,'2');
 set(document.querySelector('#redo-reason')!,'Print quality');set(document.querySelector('#redo-date')!,'2026-11-04');
 click(Array.from(document.querySelectorAll('fieldset input[type=checkbox]')).at(-1)! as HTMLElement);
}
test('authorized staff can open creation from closed sources; quantities require explicit input and no charge is the default disposition',()=>{
 render(<RedoOrderAction order={{...source,state:'closed'} as any} authorized />);fill();
 expect(document.querySelectorAll('fieldset input[type=number]')).toHaveLength(1);
 expect((document.querySelector('#redo-disposition') as HTMLSelectElement).value).toBe('no_customer_charge');expect(button('Confirm Create Redo Order').disabled).toBe(false);
});
test('unauthorized action is absent and unsaved changes can disable the entry point',()=>{
 render(<RedoOrderAction order={source} authorized={false}/>);expect(document.body.textContent).not.toContain('Create Redo Order');
 render(<RedoOrderAction order={source} authorized disabled/>);expect(button('Create Redo Order').disabled).toBe(true);
});
test('entry creates only selected partial work, confirms persisted data, and navigates to canonical new Order',async()=>{
 const saved={id:'redo',redoSourceOrderId:source.id,redoDisposition:'no_customer_charge',total:'0',promisedDate:'2026-11-04T12:00:00.000Z',lineItems:[{redoSourceLineItemId:'line-a',quantity:2}]};
 (apiFetch as jest.Mock).mockResolvedValueOnce({ok:true,status:201,json:async()=>({order:{id:'redo'}})}).mockResolvedValueOnce({ok:true,json:async()=>saved});
 render(<RedoOrderAction order={source} authorized/>);fill();
 await act(async()=>{button('Confirm Create Redo Order').click();});
 expect((apiFetch as jest.Mock).mock.calls[0][0]).toBe('/api/orders/original/redo');
 const payload=JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body);expect(payload.lines).toEqual([{sourceLineItemId:'line-a',quantity:2,expectedUpdatedAt:source.updatedAt}]);expect(payload.disposition).toBe('no_customer_charge');expect(payload.confirmed).toBe(true);
 expect(navigate).toHaveBeenCalledWith('/orders/redo', undefined);
});
test('uncertain response retries the same durable request and does not navigate on unconfirmed readback',async()=>{
 (apiFetch as jest.Mock).mockRejectedValueOnce(new Error('Lost response')).mockResolvedValueOnce({ok:true,status:201,json:async()=>({order:{id:'redo'}})}).mockResolvedValueOnce({ok:true,json:async()=>({id:'redo',total:'999'})});
 render(<RedoOrderAction order={source} authorized/>);fill();await act(async()=>{button('Confirm Create Redo Order').click();});
 await act(async()=>{button('Retry and confirm replacement').click();});
 expect((apiFetch as jest.Mock).mock.calls[0][1].body).toBe((apiFetch as jest.Mock).mock.calls[1][1].body);expect(navigate).not.toHaveBeenCalled();expect(document.querySelector('[role=alert]')?.textContent).toContain('unconfirmed');
});
test('double-click while pending issues only one create request',async()=>{
 let resolve:any;(apiFetch as jest.Mock).mockReturnValue(new Promise(r=>{resolve=r;}));
 render(<RedoOrderAction order={source} authorized/>);fill();const submit=button('Confirm Create Redo Order');act(()=>{submit.click();submit.click();});expect(apiFetch).toHaveBeenCalledTimes(1);
 await act(async()=>{resolve({ok:false,status:400,json:async()=>({message:'Invalid selection'})});});
});
test('invalid parent/child quantities are rejected before the API',async()=>{
 render(<RedoOrderAction order={{...source,lineItems:[{...source.lineItems[0],lineItemRole:"parent"},{...source.lineItems[1],lineItemRole:"child",parentLineItemId:'line-a'}]}} authorized/>);fill();
 set(document.querySelector('[aria-label="Replacement quantity: Stakes"]')!,'3');await act(async()=>{button('Confirm Create Redo Order').click();});expect(apiFetch).not.toHaveBeenCalled();expect(document.querySelector('[role=alert]')?.textContent).toContain('proportions');
});
test('persistent banner links root and immediate source and lists every related Redo',()=>{
 render(<RedoOrderIdentification order={{...source,redoRootOrderId:'original',redoReason:'Print quality',redoExplanation:'Color mismatch',status:'in_production',state:'open',promisedDate:'2026-11-04T12:00:00Z',redoOriginal:{id:'original',orderNumber:'12345'},redoSource:{id:'previous-redo',orderNumber:'12346'},relatedRedos:[{id:'redo-a',orderNumber:'12346',redoReason:'Print quality',promisedDate:'2026-11-04',status:'new',state:'open'},{id:'redo-b',orderNumber:'12347',redoReason:'Missing pieces',promisedDate:'2026-11-05',status:'new',state:'open'}]} as any}/>);
 expect(document.body.textContent).toContain('REDO / REPLACEMENT ORDER');expect(document.body.textContent).toContain('NO CUSTOMER CHARGE');
 expect(document.querySelector('a[href="/orders/original"]')?.textContent).toBe('#12345');expect(document.querySelector('a[href="/orders/previous-redo"]')).not.toBeNull();expect(document.querySelectorAll('section[aria-label="Related replacement orders"] li')).toHaveLength(2);
});

test('a persisted routing blocker remains prominent after a fresh render',()=>{
 render(<RedoOrderIdentification order={{...source,redoRootOrderId:'original',redoOriginal:{id:'original',orderNumber:'12345'},status:'new',state:'open',lineItems:[{id:'pending-line',description:'Signs',workflowState:'new',productionNotes:'Configure production station roll. Then use Save & Route Jobs.'}]} as any}/>);
 expect(document.body.textContent).toContain('Action needed for Signs');expect(document.body.textContent).toContain('Configure production station roll');expect(document.body.textContent).toContain('Save & Route Jobs');
});

test('no selected replacement line has an understandable error',async()=>{
 render(<RedoOrderAction order={source} authorized/>);click(button('Create Redo Order'));set(document.querySelector('#redo-date')!,'2026-10-30');click(Array.from(document.querySelectorAll('fieldset input[type=checkbox]')).at(-1)! as HTMLElement);
 await act(async()=>{button('Confirm Create Redo Order').click();});expect(apiFetch).not.toHaveBeenCalled();expect(document.querySelector('[role=alert]')?.textContent).toBe('Select at least one item to reproduce.');
});
test('selected empty quantity identifies the product',async()=>{
 render(<RedoOrderAction order={source} authorized/>);fill();set(document.querySelector('[aria-label="Replacement quantity: Signs"]')!,'');await act(async()=>{button('Confirm Create Redo Order').click();});expect(document.querySelector('[role=alert]')?.textContent).toBe('Enter a replacement quantity for Signs.');expect(apiFetch).not.toHaveBeenCalled();
});
test('missing promised date is separate from source timestamps',async()=>{
 render(<RedoOrderAction order={source} authorized/>);fill();set(document.querySelector('#redo-date')!,'');await act(async()=>{button('Confirm Create Redo Order').click();});expect(document.querySelector('[role=alert]')?.textContent).toBe('Select a promised date.');expect(apiFetch).not.toHaveBeenCalled();
});
test.each([undefined,'invalid','2026-10-01T17:37:13'])('invalid source token %s fails safely and requests refresh',async updatedAt=>{
 render(<RedoOrderAction order={{...source,updatedAt} as any} authorized/>);fill();await act(async()=>{button('Confirm Create Redo Order').click();});expect(document.querySelector('[role=alert]')?.textContent).toContain('source Order timestamp is missing or invalid');expect(apiFetch).not.toHaveBeenCalled();
});
test('supported PostgreSQL Order token and a valid promised date proceed without losing microseconds',async()=>{
 (apiFetch as jest.Mock).mockResolvedValueOnce({ok:false,status:409,json:async()=>({code:'STALE_SOURCE',message:'Order changed'})});
 render(<RedoOrderAction order={{...source,updatedAt:'2026-10-01 17:37:13.418115'}} authorized/>);fill();set(document.querySelector('#redo-date')!,'2026-10-30');await act(async()=>{button('Confirm Create Redo Order').click();});
 const payload=JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body);expect(payload.expectedUpdatedAt).toBe('2026-10-01T17:37:13.418115Z');expect(payload.promisedDate).toBe('2026-10-30');expect(document.querySelector('[role=alert]')?.textContent).toContain('Refresh the source Order');expect(navigate).not.toHaveBeenCalled();
});
test('a missing selected line token is explained without a generic datetime error',async()=>{
 render(<RedoOrderAction order={{...source,lineItems:[{...source.lineItems[0],updatedAt:undefined}]} as any} authorized/>);fill();await act(async()=>{button('Confirm Create Redo Order').click();});expect(document.querySelector('[role=alert]')?.textContent).toContain('Source information for Signs is missing or invalid');expect(apiFetch).not.toHaveBeenCalled();
});

const paidSource={...source,lineItems:source.lineItems.map(line=>({...line,totalPrice:line.id==='line-a'?'209.00':'100.00'}))};
const reviewed={reviewKey:'a'.repeat(64),subtotalCents:3500,taxCents:245,shippingCents:500,totalCents:4245,taxRate:0.07,lines:[{sourceLineItemId:'line-a',quantity:2,sellingTotalCents:3500,taxCents:245,includedInParent:false}]};
function paidFill(){render(<RedoOrderAction order={paidSource} authorized/>);fill();set(document.querySelector('#redo-disposition')!,'charge_customer');}
async function reviewPaid(){
 set(document.querySelector('[aria-label="Replacement selling total: Signs"]')!,'35.00');
 set(document.querySelector('#redo-shipping')!,'manual');set(document.querySelector('[aria-label="Replacement shipping charge"]')!,'5.00');
 await act(async()=>{button('Review customer total').click();});
}
test('paid replacement requires explicit prices and shipping; original prices are references only',async()=>{
 paidFill();expect((document.querySelector('[aria-label="Replacement selling total: Signs"]') as HTMLInputElement).value).toBe('');expect(document.body.textContent).toContain('Original selling total: $209.00 for 10 pieces');expect(button('Confirm Create Redo Order').disabled).toBe(true);
 await act(async()=>{button('Review customer total').click();});expect(apiFetch).not.toHaveBeenCalled();expect(document.querySelector('[role=alert]')?.textContent).toContain('Enter a valid replacement selling price for Signs');
 set(document.querySelector('[aria-label="Replacement selling total: Signs"]')!,'35');await act(async()=>{button('Review customer total').click();});expect(apiFetch).not.toHaveBeenCalled();expect(document.querySelector('[role=alert]')?.textContent).toContain('shipping');
});
test('paid review shows authoritative tax/shipping total and requires fresh explicit charge confirmation',async()=>{
 (apiFetch as jest.Mock).mockResolvedValueOnce({ok:true,json:async()=>({preview:reviewed})});paidFill();await reviewPaid();
 expect(document.querySelector('section[aria-label="Reviewed replacement total"]')?.textContent).toContain('Customer total: $42.45');expect(document.body.textContent).toContain('Applicable tax: $2.45');expect(button('Confirm Create Redo Order').disabled).toBe(true);
 click(document.querySelector('#redo-confirm')!);expect(button('Confirm Create Redo Order').disabled).toBe(false);
 set(document.querySelector('[aria-label="Replacement quantity: Signs"]')!,'1');expect(document.querySelector('section[aria-label="Reviewed replacement total"]')).toBeNull();expect(button('Confirm Create Redo Order').disabled).toBe(true);expect(document.body.textContent).toContain('Customer total requires review');
});
test('paid create uses reviewed explicit totals and persisted readback before navigation',async()=>{
 const saved={id:'paid-redo',redoSourceOrderId:source.id,redoDisposition:'charge_customer',subtotal:'35',tax:'2.45',shippingCents:500,total:'42.45',promisedDate:'2026-11-04T12:00:00.000Z',lineItems:[{redoSourceLineItemId:'line-a',quantity:2,overridePriceCents:3500}]};
 (apiFetch as jest.Mock).mockResolvedValueOnce({ok:true,json:async()=>({preview:reviewed})}).mockResolvedValueOnce({ok:true,status:201,json:async()=>({order:{id:'paid-redo'}})}).mockResolvedValueOnce({ok:true,json:async()=>saved});
 paidFill();await reviewPaid();click(document.querySelector('#redo-confirm')!);await act(async()=>{button('Confirm Create Redo Order').click();});
 const preview=JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body),created=JSON.parse((apiFetch as jest.Mock).mock.calls[1][1].body);
 expect((apiFetch as jest.Mock).mock.calls[0][0]).toBe('/api/orders/original/redo/preview');expect(created).toEqual({...preview,confirmed:true,pricingReview:reviewed.reviewKey});expect(created.lines[0]).toMatchObject({quantity:2,priceOverrideTotalCents:3500});expect(created.shipping).toEqual({decision:'manual',amountCents:500});expect(navigate).toHaveBeenCalledWith('/orders/paid-redo', undefined);
});
test('uncertain paid create retries the identical reviewed request and rejects incorrect financial readback',async()=>{
 (apiFetch as jest.Mock).mockResolvedValueOnce({ok:true,json:async()=>({preview:reviewed})}).mockRejectedValueOnce(new Error('Lost response')).mockResolvedValueOnce({ok:true,status:201,json:async()=>({order:{id:'paid-redo'}})}).mockResolvedValueOnce({ok:true,json:async()=>({id:'paid-redo',redoSourceOrderId:source.id,redoDisposition:'charge_customer',subtotal:'35',tax:'2.45',total:'42.45',shippingCents:0,promisedDate:'2026-11-04',lineItems:[{redoSourceLineItemId:'line-a',quantity:2,overridePriceCents:3500}]})});
 paidFill();await reviewPaid();click(document.querySelector('#redo-confirm')!);await act(async()=>{button('Confirm Create Redo Order').click();});await act(async()=>{button('Retry and confirm replacement').click();});expect((apiFetch as jest.Mock).mock.calls[1][1].body).toBe((apiFetch as jest.Mock).mock.calls[2][1].body);expect(navigate).not.toHaveBeenCalled();expect(document.querySelector('[role=alert]')?.textContent).toContain('unconfirmed');
});
test('paid identification states the separate commercial treatment',()=>{
 render(<RedoOrderIdentification order={{...source,redoRootOrderId:'original',redoDisposition:'charge_customer'} as any}/>);expect(document.body.textContent).toContain('CHARGE CUSTOMER — separate replacement pricing');expect(document.body.textContent).not.toContain('NO CUSTOMER CHARGE');
});


test('operational assembly permits explicit backer reuse, shows size/artwork and verifies positive-only readback',async()=>{
 const grouped={...source,lineItems:[{...source.lineItems[0],width:'24',height:'18',lineItemRole:'standalone'},{...source.lineItems[1],lineItemRole:'standalone',parentLineItemId:'line-a'}]};
 render(<RedoOrderAction order={grouped} authorized/>);fill();
 set(document.querySelector('[aria-label="Replacement quantity: Signs"]')!,'1');set(document.querySelector('[aria-label="Replacement quantity: Stakes"]')!,'0');set(document.querySelector('#redo-reason')!,'Shipping damage');
 expect(document.body.textContent).toContain('24 × 18 in');expect(document.body.textContent).toContain('Assembly: Signs');expect(document.body.textContent).toContain('Reuse existing');expect(document.body.textContent).toContain('Vinyl.pdf');
 click(Array.from(document.querySelectorAll('button')).find(item=>item.textContent?.includes('Vinyl.pdf'))!);expect(document.body.textContent).toContain('Source preview: file-1');
 (apiFetch as jest.Mock).mockResolvedValueOnce({ok:true,json:async()=>({order:{id:'replacement'}})}).mockResolvedValueOnce({ok:true,json:async()=>({id:'replacement',redoSourceOrderId:'original',redoDisposition:'no_customer_charge',total:'0',promisedDate:'2026-11-04',lineItems:[{redoSourceLineItemId:'line-a',quantity:1}]})});
 await act(async()=>{button('Confirm Create Redo Order').click();});
 const payload=JSON.parse((apiFetch as jest.Mock).mock.calls[0][1].body);expect(payload.lines.map((line:any)=>line.quantity)).toEqual([1,0]);expect(payload.reason).toBe('Shipping damage');expect(navigate).toHaveBeenCalledWith('/orders/replacement', undefined);
});
test('reused components do not need selling prices, and unresolved blank component decisions retain edits',async()=>{
 render(<RedoOrderAction order={{...source,lineItems:[source.lineItems[0],{...source.lineItems[1],parentLineItemId:'line-a'}]}} authorized/>);fill();
 await act(async()=>{button('Confirm Create Redo Order').click();});expect(apiFetch).not.toHaveBeenCalled();expect(document.querySelector('[role=alert]')?.textContent).toContain('Stakes');expect((document.querySelector('[aria-label="Replacement quantity: Signs"]') as HTMLInputElement).value).toBe('2');
 set(document.querySelector('[aria-label="Replacement quantity: Stakes"]')!,'0');set(document.querySelector('#redo-disposition')!,'charge_customer');
 expect(document.querySelector('[aria-label="Replacement selling total: Signs"]')).not.toBeNull();expect(document.querySelector('[aria-label="Replacement selling total: Stakes"]')).toBeNull();
});

test('paid authorization stays checked in a workspace and resets when shipping changes', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ preview: reviewed }) });
  render(<WorkspaceBoundary workspaceId="order-tab"><RedoOrderAction order={paidSource} authorized /></WorkspaceBoundary>);
  const scopedField = (id: string) => document.getElementById(`ws-order-tab--${id}`)!;
  click(button('Create Redo Order'));
  click(document.querySelector<HTMLElement>('fieldset input[type=checkbox]')!);
  set(document.querySelector<HTMLInputElement>('[aria-label="Replacement quantity: Signs"]')!, '2');
  set(scopedField('redo-reason') as HTMLSelectElement, 'Print quality');
  set(scopedField('redo-date') as HTMLInputElement, '2026-11-04');
  set(scopedField('redo-disposition') as HTMLSelectElement, 'charge_customer');
  set(document.querySelector<HTMLInputElement>('[aria-label="Replacement selling total: Signs"]')!, '35.00');
  set(scopedField('redo-shipping') as HTMLSelectElement, 'manual');
  const shipping = document.querySelector<HTMLInputElement>('[aria-label="Replacement shipping charge"]')!;
  set(shipping, '5.00');
  await act(async () => { button('Review customer total').click(); });

  const confirmation = scopedField('redo-confirm') as HTMLInputElement;
  click(confirmation);
  expect(confirmation.checked).toBe(true);
  expect(button('Confirm Create Redo Order').disabled).toBe(false);

  set(shipping, '6.00');
  expect(confirmation.checked).toBe(false);
  expect(button('Confirm Create Redo Order').disabled).toBe(true);
});
