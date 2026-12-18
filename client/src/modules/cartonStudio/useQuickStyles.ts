import { useEffect, useState } from "react";
import { styleSchema, type Style } from "@shared/cartonStudio/shared";

const limit = 5;
type Preferences = { pinned: Style[]; recent: Style[] };

function validStyles(value: unknown): Style[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<Style>();
  for (const item of value) {
    const result = styleSchema.safeParse(item);
    if (result.success) ids.add(result.data);
    if (ids.size === limit) break;
  }
  return Array.from(ids);
}

function readPreferences(key: string): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    return { pinned: validStyles(saved.pinned), recent: validStyles(saved.recent) };
  } catch {
    return { pinned: [], recent: [] };
  }
}

// Studio remounts when the active organization or operator changes.
// Remember only style codes, never orders, board choices or dimensions.
export function useQuickStyles(scope: readonly string[], active?: Style) {
  const key = JSON.stringify([...scope, "quick-styles-v1"]);
  const [prefs, setPrefs] = useState(() => readPreferences(key));
  const [temporary, setTemporary] = useState(false);

  useEffect(() => {
    if (!active) return;
    setPrefs((previous) => {
      if (previous.recent[0] === active) return previous;
      const recent = [active, ...previous.recent.filter((id) => id !== active)];
      return { ...previous, recent: recent.slice(0, limit) };
    });
  }, [active]);

  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(prefs));
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }, [key, prefs]);

  function togglePin(style: Style) {
    setPrefs((previous) => {
      const pinned = previous.pinned.includes(style)
        ? previous.pinned.filter((id) => id !== style)
        : [...previous.pinned, style];
      return { ...previous, pinned: pinned.slice(0, limit) };
    });
  }
  return { ...prefs, limit, togglePin, temporary };
}
