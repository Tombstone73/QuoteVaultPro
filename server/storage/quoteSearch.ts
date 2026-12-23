import { customerContacts, customers, orders, quotes } from "@shared/schema";
import { eq, sql } from "drizzle-orm";
import { WORKFLOW_TO_DB } from "@shared/quoteWorkflow";
import { normalizeRole } from "@shared/roleAccess";

export type QuoteListActor = { organizationId: string; userId: string; organizationRole?: string | null };

export function canListPendingApprovals(role: unknown) {
    return ["owner", "admin", "manager", "employee"].includes(normalizeRole(role));
}

/** Ordinary list scope, not the tenant-wide approval queue, detail or global search. */
export function quoteListConditions(actor: QuoteListActor, source?: string) {
    const role = normalizeRole(actor.organizationRole);
    const conditions = [eq(quotes.organizationId, actor.organizationId)];
    if (role !== "owner" && role !== "admin") conditions.push(eq(quotes.userId, actor.userId));
    const effectiveSource = source || (["manager", "employee"].includes(role) ? "internal" : undefined);
    if (effectiveSource) conditions.push(eq(quotes.source, effectiveSource));
    return conditions;
}

/** SQL counterpart of getEffectiveWorkflowState, used before counting and paging. */
export function quoteListWorkflow(organizationId: string) {
    // Line selections link an order immediately. The final pointer waits for all eligible lines.
    const converted = sql<boolean>`(${quotes.convertedToOrderId} is not null OR exists (
        select 1 from ${orders} where ${orders.quoteId} = ${quotes.id} and ${orders.organizationId} = ${organizationId}
    ))`;
    const state = sql<string>`case when ${converted} then 'converted'
        when ${quotes.status} = 'pending' and ${quotes.validUntil} < now() then 'expired'
        when ${quotes.status} = 'pending' then 'sent'
        when ${quotes.status} = 'active' then 'approved'
        when ${quotes.status} = 'canceled' then 'rejected'
        else ${quotes.status}::text end`;
    return { converted, state };
}

/** Native list filters use stored statuses except for the two derived buckets. */
export function quoteListStatusFilter(organizationId: string, status?: string) {
    if (!status) return undefined;
    const { converted } = quoteListWorkflow(organizationId);
    if (status === 'converted') return converted;
    if (status === 'expired') return sql`(${quotes.status} = 'pending' and ${quotes.validUntil} < now() and not ${converted})`;
    if (Object.hasOwn(WORKFLOW_TO_DB, status)) return eq(quotes.status, WORKFLOW_TO_DB[status as keyof typeof WORKFLOW_TO_DB]);
}

/** Applied inside the existing authorized Quote query, including its count. */
export function buildQuoteSearchCondition(organizationId: string, search: string) {
    // Search literal text, rather than allowing SQL LIKE wildcards from user input.
    const literal = search.trim().replace(/[\\%_]/g, "\\$&");
    const term = `%${literal}%`;
    // Legacy Quotes may store only a numeric identity, even when staff type QT-.
    const numberTerm = `%${literal.replace(/^QT[-\s]*(?=\d)/i, "")}%`;
    return sql`(
        ${quotes.quoteNumber}::text ilike ${numberTerm}
        OR ${quotes.numberCore}::text ilike ${numberTerm}
        OR ${quotes.displayNumber} ilike ${term}
        OR ${quotes.label} ilike ${term}
        OR ${quotes.customerName} ilike ${term}
        OR ${customers.companyName} ilike ${term}
        OR exists (
            select 1 from ${customerContacts}
            where ${customerContacts.id} = ${quotes.contactId}
              and ${customerContacts.organizationId} = ${organizationId}
              and (
                ${customerContacts.firstName} ilike ${term}
                OR ${customerContacts.lastName} ilike ${term}
                OR ${customerContacts.email} ilike ${term}
                OR concat_ws(' ', ${customerContacts.firstName}, ${customerContacts.lastName}) ilike ${term}
              )
        )
        OR exists (
            select 1 from ${orders}
            where ${orders.organizationId} = ${organizationId}
              and (${orders.quoteId} = ${quotes.id} OR ${orders.id} = ${quotes.convertedToOrderId})
              and ${orders.poNumber} ilike ${term}
        )
    )`;
}
