import type { ColumnWidthMode, ColumnAutoSizing } from "@/lib/tableColumnSizing";
import * as React from "react";

export type ColumnConfig = {
  id: string;
  label: string;
  visible: boolean;
  order: number;
  /** Required identity/action columns must remain available. */
  locked?: boolean;
  /** Required columns may be reordered, but may never be hidden. */
  required?: boolean;
  /** Persisted desktop table width in pixels. */
  width?: number;
  minWidth?: number;
  maxWidth?: number | null;
  fixedWidth?: boolean;
  defaultWidth?: number;
  widthMode?: ColumnWidthMode;
  autoSizing?: ColumnAutoSizing;
  displayName?: string;
};

// A positive width leaves an edge available for widening the column again.
export const MIN_TABLE_COLUMN_WIDTH = 1;

export function clampTableColumnWidth(column: ColumnConfig, width: number): number {
  const minimum = column.minWidth ?? MIN_TABLE_COLUMN_WIDTH;
  const maximum = Math.max(minimum, column.maxWidth === null ? Infinity : column.maxWidth ?? 600);
  return Math.min(maximum, Math.max(minimum, Math.round(width)));
}

function sortByOrder(a: ColumnConfig, b: ColumnConfig) {
  return a.order - b.order;
}

/**
 * Saved layouts are intentionally treated as a preference, not a schema.
 * Rebuild from today's canonical columns so removed columns cannot break a
 * table and newly released columns remain visible for existing operators.
 */
export function mergeTableColumnConfig(defaults: ColumnConfig[], saved: unknown): ColumnConfig[] {
  const baseline = defaults.map((column, index) => ({ ...column, defaultWidth: column.width, order: index }));
  if (!Array.isArray(saved)) return baseline;

  const savedById = new Map(
    saved
      .filter((column): column is Partial<ColumnConfig> & { id: string } => Boolean(column && typeof column === "object" && typeof (column as ColumnConfig).id === "string"))
      .map((column, index) => [column.id, { ...column, order: column.order ?? index }]),
  );
  const savedOrder = baseline
    .filter((column) => savedById.has(column.id))
    .sort((left, right) => Number(savedById.get(left.id)?.order ?? left.order) - Number(savedById.get(right.id)?.order ?? right.order));
  const newColumns = baseline.filter((column) => !savedById.has(column.id));

  return [...savedOrder, ...newColumns].map((column, index) => {
    const prior = savedById.get(column.id);
    return {
      ...column,
      visible: column.locked || column.required ? true : typeof prior?.visible === "boolean" ? prior.visible : column.visible,
      width: typeof prior?.width === "number" && Number.isFinite(prior.width) && prior.width > 0
        ? prior.widthMode === "fitted" ? Math.max(MIN_TABLE_COLUMN_WIDTH, Math.round(prior.width)) : clampTableColumnWidth(column, prior.width)
        : column.width,
      widthMode: prior?.widthMode === "manual" || prior?.widthMode === "auto" || prior?.widthMode === "fitted" ? prior.widthMode : column.widthMode,
      displayName: typeof prior?.displayName === "string" ? prior.displayName
        : typeof prior?.label === "string" && prior.label !== column.label ? prior.label : column.displayName,
      order: index,
    };
  });
}

export function useTableColumnConfig(tableKey: string, defaults: ColumnConfig[], readLegacy?: () => unknown, storageKey = `tableConfig:${tableKey}`) {

  const load = React.useCallback(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) return mergeTableColumnConfig(defaults, JSON.parse(raw));
      if (readLegacy) return mergeTableColumnConfig(defaults, readLegacy());
    } catch {}
    return mergeTableColumnConfig(defaults, null);
  }, [defaults, readLegacy, storageKey]);

  const [columns, setColumns] = React.useState<ColumnConfig[]>(load);
  const fitKey = storageKey + ":auto-fit";
  const [fitPreference, setFitPreference] = React.useState<{ key: string; enabled: boolean }>();
  const loadAutoFit = () => {
    try { return localStorage.getItem(fitKey) === "true"; } catch { return false; }
  };
  const autoFit = fitPreference?.key === fitKey ? fitPreference.enabled : loadAutoFit();
  const setAutoFit = (enabled: boolean) => {
    setFitPreference({ key: fitKey, enabled });
    try { localStorage.setItem(fitKey, String(enabled)); } catch {}
  };

  React.useEffect(() => {
    setColumns(load());
  }, [load]);

  const persist = React.useCallback((next: ColumnConfig[]) => {
    setColumns(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
  }, [storageKey]);

  const setColumnVisibility = React.useCallback((id: string, visible: boolean) => {
    persist(columns.map(c => c.id === id ? { ...c, visible: c.locked || c.required ? true : visible } : c));
  }, [columns, persist]);

  const moveColumn = React.useCallback((id: string, direction: "up" | "down") => {
    const sorted = [...columns].sort(sortByOrder);
    const idx = sorted.findIndex(c => c.id === id);
    if (idx === -1) return;
    const swapIdx = direction === "up" ? idx - 1 : idx + 1;
    if (swapIdx < 0 || swapIdx >= sorted.length) return;
    const a = sorted[idx];
    const b = sorted[swapIdx];
    if (a.locked || b.locked) return;
    const next = sorted.map(c => {
      if (c.id === a.id) return { ...c, order: b.order };
      if (c.id === b.id) return { ...c, order: a.order };
      return c;
    }).sort(sortByOrder);
    persist(next);
  }, [columns, persist]);

  const setColumnWidth = React.useCallback((id: string, width: number, save = true) => {
    if (!Number.isFinite(width)) return;
    const next = columns.map((column) => column.id === id
      ? { ...column, width: clampTableColumnWidth(column, width), widthMode: "manual" as const }
      : column);
    if (save) persist(next);
    else setColumns(next);
  }, [columns, persist]);

  const reset = React.useCallback(() => {
    const next = mergeTableColumnConfig(defaults, null);
    persist(next);
  }, [defaults, persist]);

  return {
    columns: columns.sort(sortByOrder),
    storageKey,
    autoFit,
    setAutoFit,
    setColumns: (next: ColumnConfig[]) => persist(mergeTableColumnConfig(defaults, next)),
    setColumnVisibility,
    moveColumn,
    setColumnWidth,
    reset,
    canMoveColumn: (id: string, direction: "up" | "down") => {
      const sorted = [...columns].sort(sortByOrder);
      const index = sorted.findIndex((column) => column.id === id);
      const targetIndex = direction === "up" ? index - 1 : index + 1;
      return index >= 0 && targetIndex >= 0 && targetIndex < sorted.length && !sorted[index].locked && !sorted[targetIndex].locked;
    },
  };
}
