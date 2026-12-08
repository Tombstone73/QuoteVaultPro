/** Optional customer-facing heading. Product identity and descriptions stay independent. */
export function customLineTitle(specs: unknown): string {
  const value = (specs as { customTitle?: unknown } | null)?.customTitle;
  return typeof value === "string" ? value.trim() : "";
}

export function withLineTitle(specs: Record<string, unknown> | null | undefined, title: string) {
  const next = { ...specs };
  if (title.trim()) next.customTitle = title.trim();
  else delete next.customTitle;
  return next;
}
