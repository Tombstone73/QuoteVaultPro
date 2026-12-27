import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useColumnAutoWidths } from "@/components/titan/ConfiguredTableColumns";
import { canAutoFitColumn, isManualColumnWidth, resolveTableColumnWidths, type SizingColumn } from "@/lib/tableColumnSizing";

export function useFittedTableColumns(
  table: RefObject<HTMLTableElement>,
  columns: SizingColumn[],
  autoFit: boolean,
  scope: string,
  leadingWidth = 0,
  viewportRef?: RefObject<HTMLElement>,
) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const [viewportWidth, setViewportWidth] = useState(0);

  // The loading and empty states of some lists mount the table later.
  useLayoutEffect(() => {
    setViewport(viewportRef?.current ?? table.current?.parentElement ?? null);
  });
  useLayoutEffect(() => {
    if (!viewport) return;
    const measure = () => setViewportWidth(viewport.clientWidth);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(viewport);
    return () => observer?.disconnect();
  }, [viewport]);

  const measured = useColumnAutoWidths(table, columns.filter(column =>
    canAutoFitColumn(column)
    && (column.widthMode === "auto" || (autoFit && column.autoSizing?.measure !== false)),
  ).map(column => column.id));
  const key = JSON.stringify([scope, viewportWidth, autoFit, leadingWidth, columns.map(column => [column.id, column.autoSizing])]);
  const [frozen, setFrozen] = useState<{ key: string; widths: Record<string, number> } | null>(null);
  const current = frozen?.key === key && autoFit ? frozen.widths : null;
  useLayoutEffect(() => {
    setFrozen(previous => previous?.key === key ? previous : null);
  }, [key]);
  const resolved = resolveTableColumnWidths(columns, measured, viewportWidth - leadingWidth, autoFit);
  const widths = current
    ? Object.fromEntries(columns.map(column => [column.id, isManualColumnWidth(column) ? column.width : current[column.id]]))
    : resolved;

  // Keep every neighboring width anchored during a drag and on release. A
  // viewport or visible-column change gives Auto Fit a new layout to solve.
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const holdWidths = () => {
    if (!autoFit || frozenRef.current?.key === key) return;
    const next = { key, widths };
    frozenRef.current = next;
    setFrozen(next);
  };
  const recalculate = () => {
    frozenRef.current = null;
    setFrozen(null);
  };

  // Keep the displayed widths of participating columns when turning Auto Fit off.
  // The settings adapter persists these updates in its existing format.
  const prepareAutoFitChange = (enabled: boolean, displayedWidths = widths) => {
    recalculate();
    const updates = new Map<string, { width: number; widthMode: "fitted" }>();
    if (enabled) return updates;
    for (const column of columns) {
      if (!canAutoFitColumn(column)) continue;
      updates.set(column.id, { width: displayedWidths[column.id], widthMode: "fitted" });
    }
    return updates;
  };

  return { widths, viewportWidth, holdWidths, recalculate, prepareAutoFitChange };
}
