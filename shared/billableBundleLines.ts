/** A cancelled/voided line remains for operational history, but not for the
 * Order's current commercial snapshot. */
export function isCommerciallyRemovedLine(line: { status?: string | null }): boolean {
  return ["canceled", "cancelled", "void", "voided"].includes(
    String(line.status ?? "").trim().toLowerCase(),
  );
}

/**
 * A `parent` line is a synthetic bundle wrapper whose stored amount represents
 * its children. A normal line linked to another normal line is only an
 * operational relationship: both lines keep their own commercial amounts.
 *
 * This distinction prevents a linked existing child from disappearing from
 * billing after its parent's standalone price is intentionally left unchanged.
 */
type BundleMembership = { id?: string | null; parentLineItemId?: string | null; lineItemRole?: string | null; status?: string | null };

export function getBillableBundleRoots<T extends BundleMembership>(lineItems: T[]): T[] {
  const activeLines = lineItems.filter((line) => !isCommerciallyRemovedLine(line));
  const byId = new Map<string, T>(activeLines
    .filter((line): line is T & { id: string } => typeof line.id === "string")
    .map((line) => [line.id, line]));

  return activeLines.filter((line) => {
    if (!line.parentLineItemId) return true;
    const parent = byId.get(String(line.parentLineItemId));
    // Only a dedicated wrapper owns a child's commercial total. If the
    // relationship points to a normal line (or an orphaned legacy row), keep
    // the child independently billable rather than silently losing its value.
    return parent?.lineItemRole !== "parent";
  });
}
