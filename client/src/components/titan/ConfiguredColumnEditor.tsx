import type { RefObject } from "react";
import { ColumnConfig as Editor, type ColumnDefinition, type ColumnSettings, type ColumnState } from "./ColumnConfig";
import { useFittedTableColumns } from "@/hooks/useFittedTableColumns";
import type { ColumnConfig, useTableColumnConfig } from "@/hooks/useTableColumnConfig";
import { isManualColumnWidth } from "@/lib/tableColumnSizing";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

export function columnHeading(column: ColumnConfig) {
  return column.displayName?.trim() || column.label;
}

export function useConfiguredColumnLayout(
  config: ReturnType<typeof useTableColumnConfig>,
  table: RefObject<HTMLTableElement>,
  { leadingWidth = 0, hiddenColumn, viewportRef }: {
    leadingWidth?: number; hiddenColumn?: string; viewportRef?: RefObject<HTMLElement>;
  } = {},
) {
  const columns = config.columns.filter(col => col.visible && col.id !== hiddenColumn).map(col => ({
    id: col.id, width: col.width ?? 120, defaultWidth: col.defaultWidth ?? col.width ?? 120,
    widthMode: col.widthMode, autoSizing: col.autoSizing,
    fixedWidth: col.fixedWidth || col.id === "actions" || col.id === "select",
  }));
  const fit = useFittedTableColumns(table, columns, config.autoFit, config.storageKey, leadingWidth, viewportRef);
  const renderedColumns = config.columns.map(col => ({ ...col, width: fit.widths[col.id] ?? col.width }));
  const resize = (id: string, width: number, save?: boolean) => {
    fit.holdWidths();
    config.setColumnWidth(id, width, save);
  };
  const onChange = (next: ColumnConfig[]) => {
    const hasAutoReset = next.some(col => col.widthMode === "auto"
      && config.columns.find(prior => prior.id === col.id)?.widthMode !== "auto");
    if (hasAutoReset) fit.recalculate();
    else fit.holdWidths();
    config.setColumns(next);
  };
  const onAutoFit = (enabled: boolean) => {
    fit.recalculate();
    if (!enabled) {
      const widthsToKeep = new Set(columns.filter(col => !col.fixedWidth && !isManualColumnWidth(col)).map(col => col.id));
      config.setColumns(config.columns.map(col => widthsToKeep.has(col.id)
        ? { ...col, width: fit.widths[col.id], widthMode: "fitted" }
        : col));
    }
    config.setAutoFit(enabled);
  };
  return {
    renderedColumns, resize, viewportWidth: fit.viewportWidth,
    editorProps: {
      columns: config.columns, renderedColumns, onChange,
      onReset: () => { fit.recalculate(); config.reset(); },
      autoFit: config.autoFit, onAutoFit,
      resetAndFit: () => {
        fit.recalculate();
        config.setColumns(config.columns.map(col => ({ ...col, width: col.defaultWidth, widthMode: undefined })));
        config.setAutoFit(true);
      },
    },
  };
}

export function TableAutoFitControls({ enabled, onChange, onReset }: {
  enabled?: boolean;
  onChange: (enabled: boolean) => void;
  onReset?: () => void;
}) {
  return <div className="flex flex-wrap items-center justify-between gap-2">
    <Label className="flex items-center gap-2"><Switch checked={enabled} onCheckedChange={onChange} />Auto Fit</Label>
    <Button type="button" size="sm" variant="outline" onClick={onReset}>Reset widths & fit</Button>
  </div>;
}

export function ConfiguredColumnEditor({ columns, renderedColumns, onChange, onReset, testId, autoFit, onAutoFit, resetAndFit }: {
  columns: ColumnConfig[];
  renderedColumns: ColumnConfig[];
  onChange: (columns: ColumnConfig[]) => void;
  onReset: () => void;
  testId?: string;
  autoFit?: boolean;
  onAutoFit?: (checked: boolean) => void;
  resetAndFit?: () => void;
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
  const settings: ColumnSettings = Object.fromEntries(columns.map(col => [col.id, {
    visible: col.visible, width: col.width ?? 120, displayName: col.displayName, widthMode: col.widthMode,
  }]));
  settings._columnOrder = columns.map(col => col.id);
  const renderedWidths = Object.fromEntries(renderedColumns.map(col => [col.id, col.width ?? 120]));
  const apply = (next: ColumnSettings) => {
    const byId = new Map(columns.map(col => [col.id, col]));
    onChange((next._columnOrder ?? settings._columnOrder!).flatMap((id, order) => {
      const column = byId.get(id);
      if (!column) return [];
      const state = next[id] as ColumnState;
      return [{
        ...column, order, visible: state.visible, displayName: state.displayName, widthMode: state.widthMode,
        width: state.width,
      }];
    }));
  };
  return <Editor columns={definitions} settings={settings} renderedWidths={renderedWidths} onSettingsChange={apply}
    onAutoWidth={id => onChange(columns.map(col => col.id === id ? { ...col, widthMode: "auto" } : col))}
    onReset={onReset} testId={testId} footerActions={onAutoFit && (
      <TableAutoFitControls enabled={autoFit} onChange={onAutoFit} onReset={resetAndFit} />
    )} />;
}
