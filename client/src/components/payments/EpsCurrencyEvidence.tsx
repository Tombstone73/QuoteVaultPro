import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

type Mode='test'|'live';
type Mapping={snapshot:string;merchantEnding:string;currency:string|null;revision:number};
const path='/api/payment-settings/eps-merchant-currency';

export function EpsCurrencyEvidence(){
  const [mode,setMode]=useState<Mode>('test'),[record,setRecord]=useState<Mapping|null>(null),[currency,setCurrency]=useState(''),[source,setSource]=useState('merchant_portal'),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  async function submit(write:boolean,stageOnly=false){setBusy(true);setConfirmed(false);try{
    const send=(url:string,body:unknown)=>fetch(url,{credentials:'include',method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    let response:Response;
    if(write){const staged=await send(path+'/stage',{mode,snapshot:record?.snapshot,currency,source,confirmed});const data=await staged.json();if(!staged.ok)throw new Error(data.error||'Could not stage verification.');
      if(stageOnly){setMessage('Evidence staged for your review for 15 minutes. The merchant currency has not changed.');return;}
      response=await send(path,{attestationId:data.attestationId});}
    else response=await fetch(path,{credentials:'include',cache:'no-store'});
    const data=await response.json();if(!response.ok)throw new Error(data.error||'Verification unavailable.');const next=data[mode] as Mapping|null;
    setRecord(next);setCurrency(next?.currency??'');setMessage((!next?'Save the merchant account for this mode in payment settings first. ':write?'Verification recorded. ':'')+`Organization preflight: ${data.preflight.missingMappings} missing mappings; ${data.preflight.pendingLegacy} unresolved legacy sessions.`);
  }catch(e){setRecord(null);setMessage(e instanceof Error?e.message:'Verification unavailable.');}finally{setBusy(false);}}
  return <fieldset id="eps-merchant-currency" className="space-y-3 rounded border p-4 md:col-span-2" disabled={busy}>
    <legend className="px-1 font-medium">Hosted merchant currency</legend>
    <p className="text-sm text-muted-foreground">Use the saved merchant's processor portal, settlement statement, or written processor confirmation. Do not enter an API key, account number, card data, or a document. This does not switch payment mode.</p>
    <label>Merchant environment <select value={mode} onChange={e=>{setMode(e.target.value as Mode);setRecord(null);setConfirmed(false);setMessage('');}}><option value="test">Test</option><option value="live">Live</option></select></label>{' '}
    <Button type="button" variant="outline" onClick={()=>submit(false)}>Load saved merchant</Button>
    {record&&<><p>Merchant ending {record.merchantEnding}: {record.currency?`${record.currency}, verification ${record.revision}`:'not verified'}</p>
      <label>Verified ISO currency<Input value={currency} maxLength={3} placeholder="3-letter code" onChange={e=>{setCurrency(e.target.value.toUpperCase());setConfirmed(false);}}/></label>
      <label>Evidence checked <select value={source} onChange={e=>{setSource(e.target.value);setConfirmed(false);}}><option value="merchant_portal">Merchant portal</option><option value="processor_statement">Processor statement</option><option value="processor_confirmation">Written processor confirmation</option></select></label>
      <label className="block"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> I verified the hosted transaction currency for this specific merchant and environment.</label>
      <Button type="button" variant="outline" disabled={!confirmed||currency.length!==3} onClick={()=>submit(true,true)}>Stage for review</Button>{' '}
      <Button type="button" disabled={!confirmed||currency.length!==3} onClick={()=>submit(true)}>Save currency verification</Button></>}
    <p role="status">{message}</p>
  </fieldset>;
}
