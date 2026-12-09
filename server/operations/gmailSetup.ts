import { z } from 'zod';
import { defineStaffRead, StaffOperationError, type StaffOperationActor } from './index';
import { activeEmailActor, emailAdmin } from './organizationEmail';
import { inboundEmailMailboxSettingsService } from '../services/inboundEmailMailboxSettingsService';

const available = emailAdmin;
const authorize = async (actor:StaffOperationActor) => {
  if (!await activeEmailActor(actor)) throw new StaffOperationError(403,'An active organization administrator is required.');
};
const handoff = (purpose:'inbound'|'outbound', reconnectMailboxId:string|null) => ({
  purpose, reconnectMailboxId, href: `/settings/email#${reconnectMailboxId ? `gmail-mailbox-${encodeURIComponent(reconnectMailboxId)}` : `gmail-${purpose}`}`,
  platformConfigured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
  requiresPersonalConsent: true,
  nextStep: purpose==='outbound' ? 'Open Email Settings and choose Connect Gmail to authorize sending.' : reconnectMailboxId ? 'Open the selected inbound mailbox and choose Reconnect to authorize mailbox access.' : 'Open Email Settings and choose Connect Gmail Inbound Mailbox to authorize mailbox access.',
});
export const outboundGmailSetup=defineStaffRead({id:'email.gmail_setup',description:'Prepare organization Gmail sending setup. Only the administrator in their browser can grant consent.',input:z.object({}).strict(),pureReadFields:{},transports:[{method:'GET',path:'/api/email/google/start'}],available,authorize,read:()=>handoff('outbound',null)});
export const inboundGmailSetup=defineStaffRead({id:'inbound.gmail_setup',description:'Prepare Gmail inbound mailbox setup or reconnect an existing mailbox. Requires personal browser consent.',input:z.object({reconnectMailboxId:z.string().trim().min(1).max(128).optional()}).strict(),transports:[{method:'GET',path:'/api/inbound-orders/email/mailboxes/gmail/start'}],available,
  pureReadFields:{reconnectMailboxId:'uuid'},
  async authorize(a,i){await authorize(a);if(i.reconnectMailboxId && !(await inboundEmailMailboxSettingsService.listMailboxes(a.organizationId)).some(m=>m.id===i.reconnectMailboxId && m.provider==='gmail')) throw new StaffOperationError(404,'Inbound Gmail mailbox not found.');},
  read:(_a,i)=>handoff('inbound',i.reconnectMailboxId??null)});
export type GmailSetup=ReturnType<typeof handoff>;
