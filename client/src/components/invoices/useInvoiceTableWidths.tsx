import { useLayoutEffect, useRef, useState } from "react";
import { MIN_TABLE_COLUMN_WIDTH, type ColumnConfig } from "@/hooks/useTableColumnConfig";
import { InvoiceColumnResizeHandle } from "./InvoiceColumnResizeHandle";

export function useInvoiceTableWidths(
  columns: ColumnConfig[],
  setColumnWidth: (id: string, width: number, save?: boolean) => void,
  leadingWidth = 0,
) {
  const [tableViewport, setTableViewport] = useState<HTMLDivElement | null>(null);
  const keepRightEdge = useRef(false);
  const [viewportWidth, setViewportWidth] = useState(0);
  useLayoutEffect(() => {
    const viewport = tableViewport;
    if (!viewport) return;
    const measure = () => setViewportWidth(viewport.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [tableViewport]);
  useLayoutEffect(() => {
    const viewport = tableViewport;
    if (viewport && keepRightEdge.current) viewport.scrollLeft = viewport.scrollWidth;
    keepRightEdge.current = false;
  });

  const dataColumns = columns.filter((column) => column.visible && column.id !== "actions");
  const actionsColumn = columns.find((column) => column.visible && column.id === "actions");
  const savedActionsWidth = actionsColumn ? actionsColumn.width ?? 120 : 0;
  // Retain room to reach the data and its resize handles on a narrow viewport.
  const actionsWidthLimit = viewportWidth ? Math.max(viewportWidth - 96, Math.floor(viewportWidth / 2)) : Infinity;
  const actionsWidth = Math.min(savedActionsWidth, actionsWidthLimit);
  const dataWidth = dataColumns.reduce((total, column) => total + (column.width ?? 120), leadingWidth);
  // Absorb extra viewport width without stretching any saved column.
  const spareWidth = actionsColumn ? Math.max(0, viewportWidth - dataWidth - actionsWidth) : 0;
  const tableWidth = dataWidth + spareWidth + actionsWidth;
  const columnCount = dataColumns.length + (actionsColumn ? 2 : 0);
  const lastDataColumnId = dataColumns[dataColumns.length - 1]?.id;
  const renderResizeHandle = (column: ColumnConfig) => {
    const isActions = column.id === "actions";
    const width = isActions ? actionsWidth : column.width ?? 120;
    const resize = (nextWidth: number, save: boolean) => {
      const viewport = tableViewport;
      if (viewport && (isActions || column.id === lastDataColumnId)) {
        keepRightEdge.current = viewport.scrollWidth - viewport.clientWidth - viewport.scrollLeft <= 1;
      }
      // An already capped Actions column keeps its desktop preference until dragged narrower.
      const preferredWidth = isActions && savedActionsWidth > width && nextWidth >= width
        ? savedActionsWidth
        : nextWidth;
      setColumnWidth(column.id, preferredWidth, save);
    };
    return (
      <InvoiceColumnResizeHandle
        label={column.displayName?.trim() || column.label}
        width={width}
        edge={isActions ? "left" : "right"}
        alwaysVisible
        widthRange={{
          min: Math.min(width, column.minWidth ?? MIN_TABLE_COLUMN_WIDTH),
          max: Math.min(column.maxWidth ?? Math.max(600, width), isActions ? actionsWidthLimit : Infinity),
        }}
        onPreview={(nextWidth) => resize(nextWidth, false)}
        onCommit={(nextWidth) => resize(nextWidth, true)}
      />
    );
  };

  return { setTableViewport, dataColumns, actionsColumn, tableWidth, actionsWidth, spareWidth, columnCount, renderResizeHandle };
}
