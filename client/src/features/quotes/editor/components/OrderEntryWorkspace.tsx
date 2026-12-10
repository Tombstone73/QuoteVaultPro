import { useWorkspaceFieldId } from "@/contexts/WorkspaceContext";
import type { ReactNode } from "react";

type OrderEntryWorkspaceProps = {
    identity: ReactNode;
    lineItems: ReactNode;
    fulfillment: ReactNode;
    summary: ReactNode;
    actions: ReactNode;
};

export function OrderEntryDetails({ fields, children }: { fields: ReactNode; children?: ReactNode }) {
    return <section aria-label="Order details" className="min-w-0 space-y-3 rounded-lg border border-titan-border-subtle bg-titan-bg-card p-4">
        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">{fields}</div>
        {children}
    </section>;
}

export function OrderEntryLineHeading({ children, actions }: { children?: ReactNode; actions?: ReactNode }) {
    return <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2"><h2 className="text-sm font-semibold text-foreground">Line Items</h2>{children}</div>
        {actions}
    </div>;
}

export function OrderEntrySubtotal({ amount, label = "Subtotal" }: { amount: number; label?: string }) {
    return <div className="flex justify-between gap-2 text-sm"><span className="text-muted-foreground">{label}</span><span className="font-mono font-medium">${amount.toFixed(2)}</span></div>;
}

/** Creation follows the saved Order: identity, full-width lines, then utility sections. */
export function OrderEntryWorkspace({ identity, lineItems, fulfillment, summary, actions }: OrderEntryWorkspaceProps) {
    const fieldId = useWorkspaceFieldId();
    return (
        <div className="mt-4 min-w-0 space-y-4 [&_button]:scroll-mt-56 [&_input]:scroll-mt-56 [&_select]:scroll-mt-56 [&_textarea]:scroll-mt-56" data-testid="order-entry-workspace">
            {identity}
            <section aria-label="Order line items" className="min-w-0">{lineItems}</section>
            <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(240px,0.75fr)_minmax(0,2fr)]" data-testid="order-utilities">
                <section aria-label="Order totals" className="min-w-0">{summary}</section>
                <section id={fieldId("new-order-fulfillment")} aria-label="Order fulfillment" className="min-w-0 scroll-mt-56">{fulfillment}</section>
            </div>
            <div className="min-w-0 rounded-lg border border-border bg-card p-3 shadow-sm" data-testid="order-create-actions">
                {actions}
            </div>
        </div>
    );
}
