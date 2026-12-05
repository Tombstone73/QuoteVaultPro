import { apiRequest } from './queryClient';

export async function submitReviewedEmail(url:string, payload:unknown) {
  const key=crypto.randomUUID();
  const post=(review:string)=>apiRequest('POST',url,payload,{headers:{'Idempotency-Key':key,'Email-Review':review}});
  const {revision,summary,details}=await (await post('preview')).json();
  const effects=[summary,details.orderId && `Order total: ${details.total}. ${details.attachPdf?'Attach order PDF.':'No PDF attachment.'}`,
    details.saveToCustomerContact && `Save recipient to ${details.contactId?'selected':'new'} customer contact.`].filter(Boolean);
  if(!window.confirm(effects.join('\n'))) throw new Error('Email was not queued.');
  return (await post(revision)).json();
}
