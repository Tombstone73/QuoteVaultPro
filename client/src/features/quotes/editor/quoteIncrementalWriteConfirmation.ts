import type { QuoteWithRelations } from "@shared/schema";

const protectedHeaderFields = [
    "customerId", "contactId", "label", "requestedDueDate", "deadlineJson", "shippingMethod", "shippingCents",
    "shippingInstructions", "customerNotes", "visibleInCustomerPortal", "shipToCompany", "shipToName",
    "shipToEmail", "shipToPhone", "shipToAddress1", "shipToAddress2", "shipToCity", "shipToState",
    "shipToPostalCode", "shipToCountry",
] as const;

type LineWriteQuoteSnapshot = Pick<QuoteWithRelations, "revision"> &
    Partial<Pick<QuoteWithRelations, typeof protectedHeaderFields[number]>> & {
        lineItems?: readonly { id: string; updatedAt?: string | Date | null }[];
    };

export function assertReviewedQuoteRevision(expected: number | null, actual: number): void {
    if (expected !== actual) {
        throw new Error("This Quote changed in another session. Reload before saving your changes.");
    }
}

export function confirmIncrementalQuoteLineWrite(
    before: LineWriteQuoteSnapshot,
    readback: LineWriteQuoteSnapshot,
    writtenLineId: string | null,
    writtenRevision: number,
): { revision: number; createdLineId: string | null } {
    if (!Number.isSafeInteger(writtenRevision) || writtenRevision < before.revision || readback.revision !== writtenRevision) {
        throw new Error("The saved Quote revision could not be confirmed. Reload before saving the remaining changes.");
    }
    if (writtenLineId && !readback.lineItems?.some(line => line.id === writtenLineId)) {
        throw new Error("The saved line could not be confirmed. Your draft is retained; retry before continuing.");
    }

    // Compare unwritten rows in readback order using their edit timestamps.
    const headerChanged = protectedHeaderFields.some(field => JSON.stringify(before[field]) !== JSON.stringify(readback[field]));
    const otherLines = (snapshot: LineWriteQuoteSnapshot) => (snapshot.lineItems ?? [])
        .filter(line => line.id !== writtenLineId)
        .map(line => ({ id: line.id, updatedAt: line.updatedAt ?? null }));
    if (headerChanged || JSON.stringify(otherLines(before)) !== JSON.stringify(otherLines(readback))) {
        throw new Error("This Quote also changed in another session. Reload before saving the remaining changes.");
    }

    return {
        revision: readback.revision,
        createdLineId: writtenLineId && !before.lineItems?.some(line => line.id === writtenLineId) ? writtenLineId : null,
    };
}
