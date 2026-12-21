import type { RefObject } from "react";
import { ColumnConfig as Editor, type ColumnDefinition, type ColumnSettings, type ColumnState } from "./ColumnConfig";
import { useColumnAutoWidths } from "./ConfiguredTableColumns";
import type { ColumnConfig } from "@/hooks/useTableColumnConfig";

export function columnHeading(column: ColumnConfig) {
  return column.displayName?.trim() || column.label;
}

export function useConfiguredColumnWidths(columns: ColumnConfig[], table: RefObject<HTMLTableElement>) {
  const autoWidths = useColumnAutoWidths(table, columns.filter(col => col.visible && col.widthMode === "auto").map(col => col.id));
  return columns.map(col => col.widthMode === "auto" ? { ...col, width: autoWidths[col.id] ?? col.defaultWidth ?? col.width } : col);
}

export function ConfiguredColumnEditor({ columns, renderedColumns, onChange, onReset, testId }: {
  columns: ColumnConfig[];
  renderedColumns: ColumnConfig[];
  onChange: (columns: ColumnConfig[]) => void;
  onReset: () => void;
  testId?: string;
}) {
  const definitions: ColumnDefinition[] = columns.map(column => ({
    key: column.id,
    label: column.label,
    defaultWidth: column.width,
    minWidth: column.minWidth,
    maxWidth: column.maxWidth ?? undefined,
    required: column.locked || column.required || false,
    fixedOrder: Boolean(column.locked),
    fixedName: ["actions", "select"].includes(column.id),
    fixedWidth: column.fixedWidth ?? false,
  }));
  const settings: ColumnSettings = Object.fromEntries(renderedColumns.map(col => [col.id, {
    visible: col.visible, width: col.width ?? 120, displayName: col.displayName, widthMode: col.widthMode,
  }]));
  settings._columnOrder = columns.map(col => col.id);
  const apply = (next: ColumnSettings) => {
    const byId = new Map(columns.map(col => [col.id, col]));
    onChange((next._columnOrder ?? settings._columnOrder!).flatMap((id, order) => {
      const column = byId.get(id);
      if (!column) return [];
      const state = next[id] as ColumnState;
      return [{
        ...column, order, visible: state.visible, displayName: state.displayName, widthMode: state.widthMode,
        width: state.widthMode === "auto" ? column.width : state.width,
      }];
    }));
  };
  return <Editor columns={definitions} settings={settings} onSettingsChange={apply}
    onAutoWidth={id => onChange(columns.map(col => col.id === id ? { ...col, widthMode: "auto" } : col))}
    onReset={onReset} testId={testId} />;
}
