import type { WrapLine, WrapPreview } from "./wrapNesting";

type Run = NonNullable<WrapPreview["result"]>["runs"][number];

// Price only the material in one compatible run. Tiles, rotation and allowances
// affect consumption, but each finished copy contributes its original area once.
export function allocateWrapRun(run: Run, lines: WrapLine[], widthIn: number, rateCents: number) {
  if (run.unplaced.length || !run.productionIn || !run.billableIn || !(widthIn > 0) ||
      !Number.isSafeInteger(rateCents) || rateCents <= 0) return null;
  const rows = lines.filter(line => run.lineIds.includes(line.id)).map(line => ({
    id: line.id, number: line.number, area: line.widthIn * line.heightIn * line.quantity / 144,
  }));
  const area = rows.reduce((sum, row) => sum + row.area, 0);
  const used = run.productionIn * widthIn / 144;
  const billed = run.billableIn * widthIn / 144;
  const cents = Math.round(billed * rateCents + 1e-8);
  if (!area || rows.length !== run.lineIds.length || !Number.isSafeInteger(cents) || cents <= 0) return null;
  const shares = rows.map(row => {
    const ideal = cents * row.area / area;
    return { ...row, baseCents: Math.floor(ideal), remainder: ideal - Math.floor(ideal) };
  });
  // Assign leftover pennies by largest fractional share, breaking ties in line order.
  const pennies = cents - shares.reduce((sum, row) => sum + row.baseCents, 0);
  if (pennies < 0 || pennies > shares.length) return null;
  const ranked = [...shares].sort((a,b) => b.remainder - a.remainder || a.number - b.number);
  for (const row of ranked.slice(0, pennies)) row.baseCents++;
  return { area, used, billed, cents, shares };
}
