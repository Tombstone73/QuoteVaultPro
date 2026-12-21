import type { ComponentProps } from "react";
import { TitanTableCell } from "./TitanTable";
import { cn } from "@/lib/utils";

// Keep horizontal padding inside the column so it cannot set a table-cell minimum.
export const resizableTableContentClassName =
  "truncate px-[clamp(0px,calc(50%_-_1rem),var(--resizable-table-gutter,0.75rem))]";

export function ResizableTableCell({ children, className, columnId, ...props }: ComponentProps<typeof TitanTableCell> & { columnId?: string }) {
  return (
    <TitanTableCell className={cn(className, "!px-0")} data-column-id={columnId} {...props}>
      <div className={resizableTableContentClassName}>{children}</div>
    </TitanTableCell>
  );
}
