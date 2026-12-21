import type { ColumnAutoSizing, ColumnWidthMode } from "@/lib/tableColumnSizing";
import React, { useState, useEffect } from "react";
import { MIN_TABLE_COLUMN_WIDTH } from "@/hooks/useTableColumnConfig";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { Settings2, RotateCcw, GripVertical } from "lucide-react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

export interface ColumnDefinition {
  key: string;
  label: string;
  defaultVisible?: boolean;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  sortable?: boolean;
  required?: boolean;
  fixedOrder?: boolean;
  fixedWidth?: boolean;
  autoSizing?: ColumnAutoSizing;
  fixedName?: boolean;
  align?: "left" | "center" | "right";
}

export interface ColumnState {
  visible: boolean;
  width: number;
  widthMode?: ColumnWidthMode;
  displayName?: string; // Optional override for column header display text
}

export interface ColumnSettings {
  // Stored settings include per-column state plus a special `_columnOrder` list.
  // Keep runtime shape identical, but widen the index signature so `_columnOrder` doesn't violate it.
  [key: string]: ColumnState | string[] | boolean | undefined;
  _columnOrder?: string[]; // Special key to store column order
  _autoFit?: boolean;
}

interface ColumnConfigProps {
  columns: ColumnDefinition[];
  storageKey?: string;
  settings: ColumnSettings;
  onSettingsChange: (settings: ColumnSettings) => void;
  footerActions?: React.ReactNode;
  onAutoWidth?: (key: string) => void;
  onReset?: () => void;
  renderedWidths?: Record<string, number>;
  testId?: string;
}

export function useColumnSettings(
  columns: ColumnDefinition[],
  storageKey: string
): [ColumnSettings, React.Dispatch<React.SetStateAction<ColumnSettings>>] {
  const getDefaultSettings = (): ColumnSettings => {
    const defaults: ColumnSettings = {};
    columns.forEach((col) => {
      defaults[col.key] = {
        visible: col.defaultVisible !== false,
        width: col.defaultWidth || 150,
        displayName: '', // Empty string = use default label
      };
    });
    // Initialize default column order
    defaults._columnOrder = columns.map(col => col.key);
    return defaults;
  };

  const read = () => {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        // Merge with defaults to handle new columns
        const defaults = getDefaultSettings();
        const merged = { ...defaults, ...parsed };
        // Ensure _columnOrder exists and includes all columns
        if (!merged._columnOrder || !Array.isArray(merged._columnOrder)) {
          merged._columnOrder = defaults._columnOrder;
        } else {
          // Add any new columns not in the saved order
          const savedOrder = merged._columnOrder;
          const allKeys = columns.map(col => col.key);
          const missingKeys = allKeys.filter((key: string) => !savedOrder.includes(key));
          merged._columnOrder = [...savedOrder.filter((key: string) => allKeys.includes(key)), ...missingKeys];
        }
        return merged;
      }
    } catch (e) {
      console.error("Failed to load column settings:", e);
    }
    return getDefaultSettings();
  };
  const [stored, setStored] = useState(() => ({ key: storageKey, settings: read() }));
  const settings = stored.key === storageKey ? stored.settings : read();
  const setSettings: React.Dispatch<React.SetStateAction<ColumnSettings>> = React.useCallback((action) => {
    setStored(current => {
      const existing = current.key === storageKey ? current.settings : read();
      return { key: storageKey, settings: typeof action === "function" ? action(existing) : action };
    });
  }, [columns, storageKey]);

  useEffect(() => {
    if (stored.key !== storageKey) {
      setStored({ key: storageKey, settings: read() });
      return;
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify(stored.settings));
    } catch {}
  }, [stored, storageKey]);

  return [settings, setSettings];
}

// Sortable column item component
interface SortableColumnItemProps {
  col: ColumnDefinition;
  colSettings: ColumnState;
  onVisibilityChange: (key: string, visible: boolean) => void;
  onWidthChange: (key: string, width: number) => void;
  onDisplayNameChange: (key: string, displayName: string) => void;
  isActionsColumn: boolean;
  onAutoWidth?: (key: string) => void;
}

function SortableColumnItem({
  col,
  colSettings,
  onVisibilityChange,
  onWidthChange,
  onDisplayNameChange,
  isActionsColumn,
  onAutoWidth,
}: SortableColumnItemProps) {
  const fixedOrder = col.fixedOrder ?? isActionsColumn;
  const required = col.required ?? isActionsColumn;
  const fixedWidth = col.fixedWidth ?? isActionsColumn;
  const fixedName = col.fixedName ?? isActionsColumn;
  const inputId = React.useId();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: col.key, disabled: fixedOrder });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn(
        "space-y-2 p-2 rounded-md border transition-all",
        isDragging && "opacity-50 border-titan-accent z-50",
        !isDragging && "border-transparent hover:border-border/50 hover:bg-muted/30",
        fixedOrder && fixedWidth && fixedName && "opacity-60"
      )}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          ref={setActivatorNodeRef}
          disabled={fixedOrder}
          {...attributes}
          {...listeners}
          aria-label={`Reorder ${col.label}`}
          className={cn(
            "shrink-0",
            fixedOrder ? "cursor-not-allowed" : "cursor-grab touch-none"
          )}
        >
          <GripVertical className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        </button>
        <Checkbox
          id={`${inputId}-visible`}
          checked={colSettings.visible}
          disabled={required}
          onCheckedChange={(checked) =>
            onVisibilityChange(col.key, checked === true)
          }
          onClick={(e) => e.stopPropagation()}
        />
        <Label
          htmlFor={`${inputId}-visible`}
          className={cn(
            "text-sm font-medium flex-1",
            !required && "cursor-pointer"
          )}
          onClick={(e) => e.stopPropagation()}
        >
          {col.label}
          {required && (
            <span className="ml-2 text-xs text-muted-foreground">(always visible)</span>
          )}
        </Label>
      </div>
      {colSettings.visible && (!fixedName || !fixedWidth) && (
        <div className="pl-9 space-y-3">
          {!fixedName && <div className="space-y-1">
            <Label htmlFor={`${inputId}-name`} className="text-xs text-muted-foreground">
              Display name
            </Label>
            <Input
              id={`${inputId}-name`}
              type="text"
              value={colSettings.displayName || ''}
              onChange={(e) => onDisplayNameChange(col.key, e.target.value)}
              placeholder={col.label}
              aria-label={`${col.label} display name`}
              className="h-8 text-xs"
              onClick={(e) => e.stopPropagation()}
            />
          </div>}
          {!fixedWidth && <div className="space-y-1">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Width</span>
              <span>{colSettings.width}px{colSettings.widthMode === "auto" && " · Auto"}</span>
            </div>
            <div className="flex items-center gap-2">
              <Slider
                value={[colSettings.width]}
                onValueChange={([value]) => onWidthChange(col.key, value)}
                min={onAutoWidth ? col.minWidth ?? MIN_TABLE_COLUMN_WIDTH : col.minWidth ?? 60}
                max={Math.max(colSettings.width, col.maxWidth ?? (onAutoWidth ? 600 : 300))}
                step={onAutoWidth ? 1 : 10}
                ariaLabel={`${col.label} width`}
                className="w-full"
                onClick={(e) => e.stopPropagation()}
              />
              {onAutoWidth && !isActionsColumn && (
                <Button type="button" variant={colSettings.widthMode === "auto" ? "secondary" : "outline"} size="sm" className="h-7 px-2 text-xs"
                  aria-label={`Auto size ${col.label}`} aria-pressed={colSettings.widthMode === "auto"} onClick={() => onAutoWidth(col.key)}>Auto</Button>
              )}
            </div>
          </div>}
        </div>
      )}
    </div>
  );
}

export function ColumnConfig({
  columns,
  settings,
  onSettingsChange,
  footerActions,
  onAutoWidth,
  onReset,
  renderedWidths,
  testId,
}: ColumnConfigProps) {
  const [open, setOpen] = useState(false);

  // Setup @dnd-kit sensors
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8, // Require 8px of movement before drag starts (prevents accidental drags)
      },
    })
  );

  // Get ordered columns based on settings
  const orderedColumns = React.useMemo(() => {
    const order = settings._columnOrder || columns.map(col => col.key);
    return order
      .map(key => columns.find(col => col.key === key))
      .filter(Boolean) as ColumnDefinition[];
  }, [columns, settings._columnOrder]);

  const getColumnState = (key: string, fallback?: ColumnDefinition): ColumnState => {
    const raw = settings[key];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as ColumnState;
    }
    return {
      visible: fallback?.defaultVisible !== false,
      width: fallback?.defaultWidth || 150,
      displayName: '', // Default to empty (use column's default label)
    };
  };

  const handleVisibilityChange = (key: string, visible: boolean) => {
    onSettingsChange({
      ...settings,
      [key]: { ...getColumnState(key, columns.find(c => c.key === key)), visible },
    });
  };

  const handleWidthChange = (key: string, width: number) => {
    onSettingsChange({
      ...settings,
      [key]: { ...getColumnState(key, columns.find(c => c.key === key)), width, widthMode: "manual" },
    });
  };

  const handleDisplayNameChange = (key: string, displayName: string) => {
    onSettingsChange({
      ...settings,
      [key]: { ...getColumnState(key, columns.find(c => c.key === key)), displayName },
    });
  };

  const handleReset = () => {
    if (onReset) return onReset();
    const defaults: ColumnSettings = {};
    columns.forEach((col) => {
      defaults[col.key] = {
        visible: col.defaultVisible !== false,
        width: col.defaultWidth || 150,
        displayName: '', // Reset display names to empty (use defaults)
      };
    });
    defaults._columnOrder = columns.map(col => col.key);
    onSettingsChange(defaults);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;

    if (!over || active.id === over.id) {
      return;
    }

    const fixed = (column: ColumnDefinition) => column.fixedOrder ?? column.key === "actions";
    if ([active.id, over.id].some(id => orderedColumns.some(column => column.key === id && fixed(column)))) {
      return;
    }

    const oldIndex = orderedColumns.findIndex(col => col.key === active.id);
    const newIndex = orderedColumns.findIndex(col => col.key === over.id);

    if (oldIndex === -1 || newIndex === -1) {
      return;
    }

    const movable = orderedColumns.filter(column => !fixed(column));
    const from = movable.findIndex(column => column.key === active.id);
    const to = movable.findIndex(column => column.key === over.id);
    const reordered = arrayMove(movable, from, to);
    const newOrder = orderedColumns.map(column => fixed(column) ? column : reordered.shift()!);

    onSettingsChange({
      ...settings,
      _columnOrder: newOrder.map(col => col.key),
    } as ColumnSettings);
  };

  const visibleCount = Object.values(settings).filter((s) => s && typeof s === 'object' && 'visible' in s && s.visible).length;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant={onAutoWidth ? "outline" : "ghost"}
          size={onAutoWidth ? "sm" : "icon"}
          className={onAutoWidth ? "h-8 gap-1.5 px-2.5 text-xs" : "h-8 w-8"}
          title="Configure columns"
          data-testid={testId}
        >
          <Settings2 className="h-4 w-4" aria-hidden="true" />
          {onAutoWidth && "Columns"}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80" align="end" aria-label="Column Settings">
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h4 className="font-medium text-sm">Column Settings</h4>
              <p className="text-xs text-muted-foreground">
                {visibleCount} of {columns.length} columns visible
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={handleReset}
              className="h-8 px-2"
              title="Reset to defaults"
            >
              <RotateCcw className="h-3 w-3 mr-1" />
              Reset
            </Button>
          </div>

          <div className="text-xs text-muted-foreground px-1">
            Drag the grips to reorder columns.
          </div>

          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={orderedColumns.map(col => col.key)}
              strategy={verticalListSortingStrategy}
            >
              <div className="space-y-1 max-h-[400px] overflow-y-auto pr-2">
                {orderedColumns.map((col) => {
                  const colSettings = getColumnState(col.key, col);
                  const isActionsColumn = col.key === 'actions';
                  
                  return (
                    <SortableColumnItem
                      key={col.key}
                      col={col}
                      colSettings={{ ...colSettings, width: renderedWidths?.[col.key] ?? colSettings.width }}
                      onVisibilityChange={handleVisibilityChange}
                      onWidthChange={handleWidthChange}
                      onDisplayNameChange={handleDisplayNameChange}
                      isActionsColumn={isActionsColumn}
                      onAutoWidth={onAutoWidth}
                    />
                  );
                })}
              </div>
            </SortableContext>
          </DndContext>

          {footerActions ? (
            <div className="pt-2 border-t border-border/40">
              {footerActions}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function getColumnStyle(
  settings: ColumnSettings,
  key: string,
  defaultWidth: number = 150
): React.CSSProperties {
  const raw = settings[key];
  const colSettings =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ColumnState) : undefined;
  if (!colSettings?.visible) return { display: "none" };
  return {
    width: colSettings.width || defaultWidth,
    minWidth: colSettings.width || defaultWidth,
    maxWidth: colSettings.width || defaultWidth,
  };
}

export function isColumnVisible(settings: ColumnSettings, key: string): boolean {
  const raw = settings[key];
  const colSettings =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ColumnState) : undefined;
  return colSettings?.visible !== false;
}

export function getColumnDisplayName(
  settings: ColumnSettings,
  key: string,
  defaultLabel: string
): string {
  const raw = settings[key];
  const colSettings =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ColumnState) : undefined;
  const displayName = colSettings?.displayName?.trim();
  return displayName || defaultLabel;
}

export function getColumnOrder(
  columns: ColumnDefinition[],
  settings: ColumnSettings
): ColumnDefinition[] {
  const order = settings._columnOrder || columns.map(col => col.key);
  const orderedCols = order
    .map(key => columns.find(col => col.key === key))
    .filter(Boolean) as ColumnDefinition[];
  
  // Enforce: Actions column always last
  const actionsIndex = orderedCols.findIndex(col => col.key === 'actions');
  if (actionsIndex !== -1 && actionsIndex !== orderedCols.length - 1) {
    const [actionsCol] = orderedCols.splice(actionsIndex, 1);
    orderedCols.push(actionsCol);
  }
  
  return orderedCols;
}
