import type { ComponentProps } from "react";
import { TitanTableCell } from "./TitanTable";
import { cn } from "@/lib/utils";

// Keep horizontal padding inside the column so it cannot set a table-cell minimum.
export const resizableTableContentClassName =
  "truncate px-[clamp(0px,calc(50%_-_1rem),var(--resizable-table-gutter,0.75rem))]";

export function ResizableTableCell({ children, className, columnId, title, ...props }: ComponentProps<typeof TitanTableCell> & { columnId?: string }) {
  return (
    <TitanTableCell className={cn(className, "!px-0")} data-column-id={columnId} title={title} {...props}>
      <div className={resizableTableContentClassName} onMouseEnter={event => {
        const content = event.currentTarget;
        const titledElement = event.target instanceof Element ? event.target.closest("[title]") : null;
        if (title || (titledElement && titledElement !== content)) return;
        content.title = content.scrollWidth > content.clientWidth ? content.textContent?.trim() ?? "" : "";
      }}>{children}</div>
    </TitanTableCell>
  );
}
