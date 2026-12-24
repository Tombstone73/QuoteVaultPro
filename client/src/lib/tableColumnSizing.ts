export type ColumnWidthMode = "auto" | "manual" | "fitted";

export type ColumnAutoSizing = {
  preferredWidth?: number;
  minWidth?: number;
  maxMeasuredWidth?: number;
  grow?: number;
  measure?: boolean;
};

export type SizingColumn = {
  id: string;
  width: number;
  defaultWidth: number;
  widthMode?: ColumnWidthMode;
  fixedWidth?: boolean;
  autoSizing?: ColumnAutoSizing;
};

export function isManualColumnWidth(column: SizingColumn) {
  return column.widthMode === "manual" || (!column.widthMode && column.width !== column.defaultWidth);
}

export function canAutoFitColumn(column: SizingColumn) {
  return !column.fixedWidth && !isManualColumnWidth(column);
}

export function resolveTableColumnWidths(
  columns: SizingColumn[],
  measuredWidths: Record<string, number>,
  availableWidth: number,
  autoFit: boolean,
): Record<string, number> {
  const targets = columns.map(column => {
    const { id, width, defaultWidth, widthMode, autoSizing } = column;
    if (!canAutoFitColumn(column)) return { id, width, grow: 0 };
    const measured = measuredWidths[id];
    if (!autoFit) return { id, width: widthMode === "auto" ? measured ?? defaultWidth : width, grow: 0 };

    const preferred = autoSizing?.preferredWidth ?? defaultWidth;
    const content = autoSizing?.measure === false ? preferred : measured ?? preferred;
    const capped = Math.min(content, autoSizing?.maxMeasuredWidth ?? Math.max(120, defaultWidth));
    return {
      id,
      width: Math.max(autoSizing?.minWidth ?? 40, Math.ceil(capped)),
      grow: autoSizing?.grow ?? 0,
    };
  });

  let surplus = Math.max(0, Math.floor(availableWidth) - targets.reduce((sum, column) => sum + column.width, 0));
  let remainingWeight = targets.reduce((sum, column) => sum + column.grow, 0);
  return Object.fromEntries(targets.map(column => {
    if (!column.grow) return [column.id, column.width];
    const addition = Math.floor(surplus * column.grow / remainingWeight);
    surplus -= addition;
    remainingWeight -= column.grow;
    return [column.id, column.width + addition];
  }));
}
