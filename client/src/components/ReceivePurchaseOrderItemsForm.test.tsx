import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {beforeEach,afterEach,expect,jest,test} from '@jest/globals';
import {ReceivePurchaseOrderItemsForm} from './ReceivePurchaseOrderItemsForm';
import type {PurchaseOrder} from '@/hooks/usePurchaseOrders';

const receive=jest.fn(async (_:unknown)=>undefined);
jest.mock('@/hooks/usePurchaseOrders',()=>({useReceivePurchaseOrder:()=>({mutateAsync:receive,isPending:false})}));
jest.mock('@/hooks/use-toast',()=>({useToast:()=>({toast:jest.fn()})}));
jest.mock('@/components/ui/dialog',()=>({
  Dialog:({children}: {children:React.ReactNode})=><div>{children}</div>,
  DialogContent:({children}: {children:React.ReactNode})=><div>{children}</div>,
  DialogHeader:({children}: {children:React.ReactNode})=><div>{children}</div>,
  DialogTitle:({children}: {children:React.ReactNode})=><h2>{children}</h2>,
  DialogDescription:({children}: {children:React.ReactNode})=><p>{children}</p>,
}));

let host:HTMLDivElement,root:Root;
beforeEach(()=>{Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});receive.mockClear();host=document.createElement('div');document.body.append(host);root=createRoot(host);});
afterEach(()=>{act(()=>root.unmount());host.remove();});

test('staff receipt sends the chosen effective date for the selected quantity',async()=>{
  const po={id:'po-1',poNumber:'PO-1',version:4,lineItems:[{id:'line-1',description:'UltraBoard',quantityOrdered:'3.00',quantityReceived:'0.00'}]} as PurchaseOrder;
  const close=jest.fn();
  act(()=>root.render(<ReceivePurchaseOrderItemsForm open onOpenChange={close} purchaseOrder={po}/>));
  const date=host.querySelector<HTMLInputElement>('input[aria-label="Effective received date"]')!;
  const qty=host.querySelector<HTMLInputElement>('input[aria-label="Receive quantity for UltraBoard"]')!;
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(date,'2026-12-05');
    date.dispatchEvent(new Event('input',{bubbles:true}));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(qty,'3');
    qty.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await act(async()=>{host.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));});
  expect(receive).toHaveBeenCalledWith({expectedVersion:4,items:[{lineItemId:'line-1',quantityToReceive:3,receivedDate:new Date('2026-12-05T12:00:00.000Z')}]});
  expect(close).toHaveBeenCalledWith(false);
});
