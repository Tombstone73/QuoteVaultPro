import type { ComponentProps } from "react";
import { TitanTableCell } from "@/components/titan/TitanTable";
import { cn } from "@/lib/utils";

// Keep horizontal padding inside the column so it cannot set a table-cell minimum.
export const invoiceColumnContentClassName =
  "truncate px-[clamp(0px,calc(50%_-_1rem),var(--invoice-column-gutter,0.75rem))]";

export function InvoiceDataCell({ children, className, ...props }: ComponentProps<typeof TitanTableCell>) {
  return (
    <TitanTableCell className={cn(className, "px-0")} {...props}>
      <div className={invoiceColumnContentClassName}>{children}</div>
    </TitanTableCell>
  );
}
