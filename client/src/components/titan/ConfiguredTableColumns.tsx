import { useLayoutEffect, useRef, useState, type RefObject, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { TableHead } from "@/components/ui/table";
import { InvoiceColumnResizeHandle } from "@/components/invoices/InvoiceColumnResizeHandle";
import { resizableTableContentClassName } from "./ResizableTableCell";

export const configuredTableClassName = "table-fixed table-dense text-sm [&_th]:h-10 [&_th]:whitespace-nowrap";

export function measureColumnWidth(table: HTMLTableElement | null, key: string): number | undefined {
  if (!table?.parentElement || !table.isConnected) return;
  const cells = Array.from(table.querySelectorAll<HTMLTableCellElement>("tbody td[data-column-id]")).filter(cell => cell.dataset.columnId === key);
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;width:max-content";
  probe.setAttribute("aria-hidden", "true");
  probe.inert = true;
  for (const cell of cells) {
    const content = cell.firstElementChild as HTMLElement | null;
    if (!content) continue;
    const text = content.textContent?.trim() ?? "";
    if (content.querySelector("[data-column-placeholder]")?.textContent?.trim() === text) continue;
    if ((!text || /^[\s—–-]+$/.test(text)) && !content.querySelector("svg,img")) continue;
    const copy = content.cloneNode(true) as HTMLElement;
    const sourceImages = content.querySelectorAll("img");
    copy.querySelectorAll("img").forEach((image, index) => {
      const placeholder = document.createElement("span");
      const bounds = sourceImages[index].getBoundingClientRect();
      placeholder.className = image.className;
      placeholder.style.cssText = `display:inline-block;width:${bounds.width}px;height:${bounds.height}px`;
      image.replaceWith(placeholder);
    });
    const style = getComputedStyle(cell);
    copy.style.width = "max-content";
    copy.style.maxWidth = "none";
    copy.style.font = style.font;
    copy.style.letterSpacing = style.letterSpacing;
    copy.style.textTransform = style.textTransform;
    copy.style.paddingInline = style.getPropertyValue("--resizable-table-gutter").trim() || "0.75rem";
    probe.append(copy);
  }
  if (!probe.firstElementChild) return;
  table.parentElement.append(probe);
  try {
    return Math.ceil(probe.getBoundingClientRect().width);
  } finally {
    probe.remove();
  }
}

/** Fit marked columns to the mounted page. Updates from row content stay local to the table. */
export function useColumnAutoWidths(table: RefObject<HTMLTableElement>, keys: string[]) {
  const [widths, setWidths] = useState<Record<string, number>>({});
  const activeKeys = JSON.stringify(keys);
  const observed = useRef<{ node: HTMLTableElement | null; keys: string; disconnect?: () => void }>();
  useLayoutEffect(() => () => {
    observed.current?.disconnect?.();
    observed.current = undefined;
  }, []);
  useLayoutEffect(() => {
    const node = table.current;
    if (observed.current?.node === node && observed.current.keys === activeKeys) return;
    observed.current?.disconnect?.();
    observed.current = { node, keys: activeKeys };
    const columns: string[] = JSON.parse(activeKeys);
    if (!columns.length) return;
    if (!node) {
      setWidths(current => Object.keys(current).length ? {} : current);
      return;
    }
    let frame = 0;
    const update = () => {
      const next: Record<string, number> = {};
      for (const key of columns) {
        const width = measureColumnWidth(node, key);
        if (width !== undefined) next[key] = width;
      }
      setWidths(current => Object.keys(current).length === Object.keys(next).length &&
        Object.keys(next).every(key => next[key] === current[key]) ? current : next);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(node, { subtree: true, childList: true, characterData: true });
    node.addEventListener("load", schedule, true);
    update();
    observed.current.disconnect = () => {
      observer.disconnect();
      node.removeEventListener("load", schedule, true);
      cancelAnimationFrame(frame);
    };
  }); // A table can mount after the initial data request finishes.
  return widths;
}

type ColumnHeaderProps = {
  label: string;
  sort?: "asc" | "desc" | "none";
  sortIndex?: number;
  onSort?: (shift: boolean) => void;
  resize?: (width: number, save: boolean) => void;
  width?: number;
  className?: string;
  accessory?: ReactNode;
  children?: ReactNode;
  divider?: ReactNode;
  align?: "left" | "right" | "center";
  resizeEdge?: "left" | "right";
  onDragOver?: React.DragEventHandler<HTMLTableCellElement>;
  onDrop?: React.DragEventHandler<HTMLTableCellElement>;
};

export function ConfiguredColumnHead({ label, sort, sortIndex, onSort, resize, width, className, accessory, children, divider, align, resizeEdge, onDragOver, onDrop }: ColumnHeaderProps) {
  const Icon = sort === "asc" ? ChevronUp : sort === "desc" ? ChevronDown : null;
  return (
    <TableHead onDragOver={onDragOver} onDrop={onDrop} title={label} aria-sort={onSort ? sort === "asc" ? "ascending" : sort === "desc" ? "descending" : "none" : undefined}
      className={cn("relative z-0 !px-0 whitespace-nowrap text-sm font-medium text-muted-foreground", className)}>
      <div className={cn(resizableTableContentClassName, "flex items-center gap-1", align === "right" && "justify-end", align === "center" && "justify-center")}>
        {accessory}
        {onSort ? (
          <button type="button" aria-label={`Sort by ${label}`} onClick={event => onSort(event.shiftKey)}
            className={cn("flex min-w-0 flex-1 items-center gap-1 rounded-sm text-left hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", align === "right" && "justify-end", align === "center" && "justify-center")}>
            <span className="truncate">{label}</span>
            {Icon && <Icon aria-hidden="true" className="size-4 shrink-0" />}
            {sortIndex && <span className="shrink-0 text-xs" aria-label={`Sort priority ${sortIndex}`}>{sortIndex}</span>}
          </button>
        ) : (children ?? <span className="truncate">{label}</span>)}
      </div>
      {divider}
      {resize && width !== undefined && (
        <InvoiceColumnResizeHandle label={label} width={width} edge={resizeEdge} alwaysVisible
          onPreview={value => resize(value, false)} onCommit={value => resize(value, true)} />
      )}
    </TableHead>
  );
}
