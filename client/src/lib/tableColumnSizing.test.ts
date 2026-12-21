import { resolveTableColumnWidths, type SizingColumn } from "./tableColumnSizing";

const example: SizingColumn[] = [
  { id: "job", width: 160, defaultWidth: 160, autoSizing: { grow: 2, maxMeasuredWidth: 200 } },
  { id: "customer", width: 140, defaultWidth: 140, autoSizing: { grow: 1 } },
  { id: "total", width: 80, defaultWidth: 80 },
  { id: "actions", width: 112, defaultWidth: 112, fixedWidth: true },
];

test("fills surplus with the configured growth weights and keeps compact and pinned columns at their own sizes", () => {
  expect(resolveTableColumnWidths(example, { job: 190, customer: 125, total: 70 }, 800, true))
    .toEqual({ job: 392, customer: 226, total: 70, actions: 112 });
});

test("caps outliers and lets a narrow viewport scroll instead of changing control widths", () => {
  expect(resolveTableColumnWidths(example, { job: 8000, customer: 98 }, 350, true))
    .toEqual({ job: 200, customer: 98, total: 80, actions: 112 });
});

test("preserves legacy and manual widths, including widths below the heading", () => {
  const columns = example.map(column => column.id === "job" ? { ...column, width: 44 } :
    column.id === "total" ? { ...column, width: 15, widthMode: "manual" as const } : column);
  expect(resolveTableColumnWidths(columns, { job: 180, total: 75 }, 800, true))
    .toEqual({ job: 44, customer: 629, total: 15, actions: 112 });
});

test("uses frozen fit widths with Auto Fit off and treats them as flexible on the next fit", () => {
  const columns = example.map(column => column.id === "job" ? { ...column, width: 450, widthMode: "fitted" as const } : column);
  expect(resolveTableColumnWidths(columns, {}, 800, false).job).toBe(450);
  expect(resolveTableColumnWidths(columns, {}, 800, true).job).toBe(365);
});
