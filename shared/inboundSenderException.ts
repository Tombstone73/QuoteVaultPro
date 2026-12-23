import type { InboundEmailIgnoreRule, InboundEmailTrustRule } from './schema';
import type { SenderConflict } from './inboundEmailImport';

type Trust = Pick<InboundEmailTrustRule, 'id' | 'enabled' | 'ruleValue' | 'ruleType'> & { allowedDomainIgnoreId?: string | null };
type Ignore = Pick<InboundEmailIgnoreRule, 'id' | 'enabled' | 'ruleValue' | 'ruleType'>;

// Only an explicit link between two enabled rules exempts the exact address.
// Other ignores (including exact blocks and subject rules) remain independent.
export function senderConflict(address: string | null, ignores: Ignore[], trusts: Trust[]): SenderConflict | null {
  const sender = address?.trim().toLowerCase();
  if (!sender || !/^[^@\s]+@[^@\s]+$/.test(sender)) return null;
  const domain = sender.split('@')[1];
  const ignore = ignores.find(r => r.enabled && r.ruleType === 'sender_domain' && r.ruleValue.trim().toLowerCase() === domain);
  const trust = trusts.find(r => r.enabled && r.ruleType === 'sender_email_exact' && r.ruleValue.trim().toLowerCase() === sender);
  return ignore && trust ? { sender, domain, trustId: trust.id, ignoreId: ignore.id, allowed: trust.allowedDomainIgnoreId === ignore.id } : null;
}
