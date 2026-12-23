import { useEffect, useState } from "react";
import type { InboundEmailIgnoreRuleDto as Rule } from "@shared/inboundOrdersApi";

export const ignoreSortColumns = ["Enabled", "Type", "Matches", "Usage", "Notes"] as const;
type Column = typeof ignoreSortColumns[number];
type Sort = { column: Column; direction: "ascending" | "descending" };

function readSort(key: string | null): Sort | null {
  if (!key) return null;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (ignoreSortColumns.includes(saved?.column) && ["ascending", "descending"].includes(saved.direction)) {
      return saved;
    }
  } catch { /* Storage can be disabled or contain an older preference. */ }
  return null;
}

export function useIgnoreRuleSort(userId?: string, organizationId?: string) {
  const key = userId && organizationId ? `ph:inbound:ignoreSort:${organizationId}:${userId}` : null;
  const [sort, setSort] = useState(() => readSort(key));
  useEffect(() => setSort(readSort(key)), [key]);

  function changeSort(column: Column | null) {
    const next: Sort | null = column && {
      column,
      direction: sort?.column === column
        ? (sort.direction === "ascending" ? "descending" : "ascending")
        : (column === "Enabled" ? "descending" : "ascending"),
    };
    setSort(next);
    if (!key) return;
    try {
      if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch { /* Keep the in-memory preference. */ }
  }

  return { sort, changeSort };
}

const alphabetic = new Intl.Collator("en", { sensitivity: "base" });
type Match = { rule: Rule; direct: boolean };

export function compareIgnoreRules(sort: Sort | null, a: Match, b: Match) {
  // The repository already orders enabled first, then type and value.
  // Preserve the existing sender lookup priority only in the default view.
  if (!sort) return Number(b.direct) - Number(a.direct);
  const x = a.rule, y = b.rule;
  const matches = alphabetic.compare(x.ruleValue, y.ruleValue);
  let difference: number;
  switch (sort.column) {
    case "Enabled": difference = Number(x.enabled) - Number(y.enabled); break;
    case "Type": difference = alphabetic.compare(x.ruleType, y.ruleType); break;
    case "Matches": difference = matches; break;
    case "Usage": difference = x.matchCount - y.matchCount; break;
    case "Notes": difference = alphabetic.compare(x.notes ?? "", y.notes ?? ""); break;
  }
  // Do not let a refetch's enabled-first ordering break ties after a toggle.
  return (sort.direction === "ascending" ? difference : -difference)
    || matches || alphabetic.compare(x.ruleType, y.ruleType) || x.id.localeCompare(y.id);
}
