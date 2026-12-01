import { Children, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Columns3 } from "lucide-react";
import { InvoiceColumnResizeHandle } from "@/components/invoices/InvoiceColumnResizeHandle";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ProductionStationSortHeader } from "@/components/production/ProductionStationSortHeader";
import { useAuth } from "@/hooks/useAuth";
import { useTableColumnConfig, type ColumnConfig } from "@/hooks/useTableColumnConfig";
import type { ProductionStationPage } from "@/lib/productionBoard";
import type { ProductionStationSort, ProductionStationSortField } from "@/lib/productionStationSorting";

const columns = [
  ["select", "Select", 60, 58],
  ["customer", "Client", 155, 105],
  ["order", "Order #", 100, 85],
  ["poJob", "PO / Job", 150, 110],
  ["art", "Artwork", 145, 136],
  ["media", "Material", 145, 100],
  ["due", "Due date", 145, 105],
  ["qty", "Qty", 75, 65],
  ["sides", "Sides", 90, 75],
  ["machine", "Machine", 120, 105],
  ["status", "Status and actions", 240, 185],
] as const;

const DEFAULTS: ColumnConfig[] = columns.map(([id, label, width, minWidth], order) =>
  ({ id, label, width, minWidth, order, visible: true, required: true, locked: id === "select" }));

export function useProductionQueueColumns(station: ProductionStationPage) {
  const { user } = useAuth();
  return useTableColumnConfig(`production-queue.${station}.${user?.id ?? "device"}`, DEFAULTS);
}

type Layout = ReturnType<typeof useProductionQueueColumns>;

export function ProductionQueueColumnControls({ layout }: { layout: Layout }) {
  return <Popover>
    <PopoverTrigger asChild><Button type="button" size="sm" variant="outline"><Columns3 aria-hidden="true" /> Columns</Button></PopoverTrigger>
    <PopoverContent align="end" className="max-h-[70vh] overflow-y-auto">
      {layout.columns.map((column, index, all) => <div key={column.id} className="flex items-center justify-between gap-2 text-sm">
        <span>{column.label}</span>
        <div className="flex">
          <Button type="button" size="icon" variant="ghost" aria-label={`Move ${column.label} left`}
            disabled={Boolean(column.locked || !all[index - 1] || all[index - 1].locked)}
            onClick={() => layout.moveColumn(column.id, "up")}><ArrowUp aria-hidden="true" /></Button>
          <Button type="button" size="icon" variant="ghost" aria-label={`Move ${column.label} right`}
            disabled={Boolean(column.locked || !all[index + 1] || all[index + 1].locked)}
            onClick={() => layout.moveColumn(column.id, "down")}><ArrowDown aria-hidden="true" /></Button>
        </div>
      </div>)}
      <Button type="button" size="sm" variant="outline" onClick={layout.reset}>Reset columns</Button>
    </PopoverContent>
  </Popover>;
}

export function ProductionQueueHeader({ layout, sort, onSort }: { layout: Layout; sort: ProductionStationSort | null; onSort: (field: ProductionStationSortField) => void }) {
  return <>
    <colgroup>{layout.columns.map(column => <col key={column.id} style={{ width: column.width }} />)}</colgroup>
    <TableHeader><TableRow>{layout.columns.map(column => {
      const resizeHandle = <InvoiceColumnResizeHandle label={column.label} width={column.width ?? 120}
        onPreview={width => layout.setColumnWidth(column.id, width, false)} onCommit={width => layout.setColumnWidth(column.id, width)} />;
      return column.id === "select" || column.id === "art"
        ? <TableHead key={column.id} className="relative pr-4">{column.label}{resizeHandle}</TableHead>
        : <ProductionStationSortHeader key={column.id} field={column.id as ProductionStationSortField} sort={sort} onSort={onSort}
          className="relative pr-4" align={column.id === "qty" || column.id === "sides" ? "right" : "left"} accessory={resizeHandle}>
          {column.label}
        </ProductionStationSortHeader>;
    })}</TableRow></TableHeader>
  </>;
}

export function ProductionQueueCells({ layout, children }: { layout: Layout; children: ReactNode }) {
  const cells = Children.toArray(children);
  return <>{layout.columns.map(column => cells[DEFAULTS.findIndex(initial => initial.id === column.id)])}</>;
}
