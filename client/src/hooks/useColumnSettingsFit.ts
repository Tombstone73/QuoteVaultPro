import { useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { isColumnVisible, type ColumnDefinition, type ColumnSettings, type ColumnState } from "@/components/titan/ColumnConfig";
import { useFittedTableColumns } from "./useFittedTableColumns";
import { isManualColumnWidth } from "@/lib/tableColumnSizing";

export function useColumnSettingsFit(
  table: RefObject<HTMLTableElement>,
  definitions: ColumnDefinition[],
  settings: ColumnSettings,
  setSettings: Dispatch<SetStateAction<ColumnSettings>>,
  storageKey: string,
) {
  const autoFit = settings._autoFit === true;
  const columns = definitions.filter(column => isColumnVisible(settings, column.key)).map(column => {
    const state = settings[column.key] as ColumnState;
    const defaultWidth = column.defaultWidth ?? 150;
    return {
      id: column.key, defaultWidth, width: state?.width ?? defaultWidth,
      widthMode: state?.widthMode, autoSizing: column.autoSizing, fixedWidth: column.key === "actions",
    };
  });
  const fit = useFittedTableColumns(table, columns, autoFit, storageKey);
  const [preview, setPreview] = useState<{ key: string; width: number; scope: string } | null>(null);
  const widths = { ...fit.widths };
  if (preview?.scope === storageKey && preview.key in widths) widths[preview.key] = preview.width;
  if ("actions" in widths && fit.viewportWidth) {
    widths.actions = Math.min(widths.actions, Math.max(fit.viewportWidth - 96, Math.floor(fit.viewportWidth / 2)));
  }
  const dataWidth = Object.values(widths).reduce((sum, width) => sum + width, 0);
  const spareWidth = Math.max(0, fit.viewportWidth - dataWidth);

  const resize = (key: string, requestedWidth: number, save: boolean) => {
    fit.holdWidths();
    const width = key === "actions"
      ? Math.max(36, Math.min(320, Math.round(requestedWidth)))
      : Math.max(1, Math.round(requestedWidth));
    setPreview(save ? null : { key, width, scope: storageKey });
    if (save) setSettings(current => ({
      ...current, [key]: { ...current[key] as ColumnState, width, widthMode: "manual" },
    }));
  };
  const onAutoWidth = (key: string) => {
    fit.recalculate();
    setSettings(current => ({
      ...current, [key]: { ...current[key] as ColumnState, widthMode: "auto" },
    }));
  };
  const setAutoFit = (enabled: boolean) => {
    fit.recalculate();
    setSettings(current => {
      const next: ColumnSettings = { ...current, _autoFit: enabled };
      if (!enabled) {
        for (const column of columns) {
          if (!isManualColumnWidth(column) && !column.fixedWidth) {
            next[column.id] = { ...current[column.id] as ColumnState, width: widths[column.id], widthMode: "fitted" };
          }
        }
      }
      return next;
    });
  };
  const resetAndFit = () => {
    fit.recalculate();
    setSettings(current => {
      const next: ColumnSettings = { ...current, _autoFit: true };
      for (const column of definitions) {
        next[column.key] = {
          ...current[column.key] as ColumnState,
          width: column.defaultWidth ?? 150,
          widthMode: undefined,
        };
      }
      return next;
    });
  };
  const onSettingsChange = (next: ColumnSettings) => {
    if (next._autoFit !== settings._autoFit) fit.recalculate();
    else fit.holdWidths();
    setSettings(next);
  };

  return { autoFit, setAutoFit, resetAndFit, onAutoWidth, onSettingsChange, widths, dataWidth, spareWidth, resize };
}
