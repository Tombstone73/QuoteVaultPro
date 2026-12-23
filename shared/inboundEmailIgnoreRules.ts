import type { InboundEmailIgnoreRule, InboundEmailIgnoreRuleType } from "./schema";

type Rule = Pick<InboundEmailIgnoreRule, "ruleType" | "ruleValue">;

export function normalizeInboundEmailIgnoreRuleValue(ruleType: InboundEmailIgnoreRuleType, value: string) {
  return ruleType === "sender_email_exact" || ruleType === "sender_domain" ? value.trim().toLowerCase() : value.trim();
}

// Match the rule's criteria independently of its enabled state. Intake supplies
// enabled rules only. Settings also uses this to identify disabled matches.
export function matchInboundEmailIgnoreRule(
  rule: Rule,
  message: { senderEmail: string | null; senderDomain?: string | null; subject?: string | null },
): boolean {
  const value = rule.ruleValue.trim().toLowerCase();
  if (!value) return false;
  const address = message.senderEmail?.trim().toLowerCase();
  const subject = message.subject?.trim().toLowerCase();
  switch (rule.ruleType) {
    case "sender_email_exact": return address === value;
    case "sender_domain": return (address?.split("@")[1] ?? message.senderDomain)?.trim().toLowerCase() === value;
    case "subject_exact": return subject === value;
    case "subject_contains": return subject?.includes(value) ?? false;
    default: return false;
  }
}

export function redactIgnoreRuleValue(rule: Rule): string {
  const value = rule.ruleValue;
  if (rule.ruleType === "sender_email_exact") {
    const [local, domain] = value.split("@");
    if (!domain) return value.slice(0, 3) + (value.length > 3 ? "..." : "");
    return `${local.slice(0, 2)}${local.length > 2 ? "***" : "*"}@${domain}`;
  }
  return value.length > 160 ? `${value.slice(0, 157)}...` : value;
}

export function ignoreSenderScope(type: InboundEmailIgnoreRuleType, value: string) {
  const normalized = normalizeInboundEmailIgnoreRuleValue(type, value);
  if (!normalized) return null;
  if (type === "sender_email_exact") return `Ignores only ${normalized}.`;
  if (type === "sender_domain") return `Ignores every sender at ${normalized}.`;
  return null;
}
