import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { apiFetch } from '@/lib/queryClient';
import { apiUrl } from '@/lib/apiConfig';

export function PricingReviewInput({kind,id,fields}:{kind:'formula'|'template';id?:string;fields:()=>object}) {
  const [pending,setPending]=useState(false);
  const [message,setMessage]=useState('');
  const [review,setReview]=useState('');
  async function capture() {
    setPending(true);
    setReview('');
    try {
      const path=kind==='formula'?'/api/pricing-formulas':'/api/formula-templates';
      const res=await apiFetch(apiUrl(path+(id?`/${encodeURIComponent(id)}`:'')),{
        method:id?'PATCH':'POST', headers:{'Content-Type':'application/json','X-Native-Input-Mode':'capture'}, body:JSON.stringify(fields()),
      });
      const result=await res.json();
      if (!res.ok || !result.captureId) throw new Error(result.message || 'Could not prepare this input');
      setReview(JSON.stringify(result.review,null,2));
      setMessage(`Nothing saved. For the next 20 minutes, use reference ${result.captureId} in your assistant to review the values just submitted. Later edits require a new reference.`);
    } catch(error) { setMessage(error instanceof Error?error.message:'Could not prepare this input'); }
    finally { setPending(false); }
  }
  return <div className="space-y-1"><Button type="button" variant="outline" disabled={pending} onClick={capture}>Prepare for review</Button>
    {message && <p role="status" className="max-w-sm break-words text-sm">{message}</p>}
    {review && <details><summary>Exact captured changes</summary><pre className="max-h-60 max-w-sm overflow-auto text-xs">{review}</pre></details>}</div>;
}
