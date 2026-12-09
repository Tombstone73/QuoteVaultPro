/** Only a persisted canonical ID denotes bytes. External references are browser navigation, never storage locators. */
export function quoteFileAccess(row: { fileRecordId?: string | null; fileUrl?: string | null }) {
  if (row.fileRecordId) return { kind: 'canonical' as const, referenceUrl: null };
  const raw = row.fileUrl ?? '';
  if (raw.length <= 2048 && /^https?:\/\//i.test(raw) && !/[\s\\\x00-\x1f\x7f]/.test(raw)) {
    try {
      const u = new URL(raw);
      if (!u.username && !u.password && !/^\/objects(?:\/|$)/i.test(u.pathname)) return { kind: 'external_link_only' as const, referenceUrl: raw };
    } catch { /* Invalid historical metadata is unavailable. */ }
  }
  return { kind: 'unavailable' as const, referenceUrl: null };
}

export function quoteDownloadAccess(row: Parameters<typeof quoteFileAccess>[0], canonicalUrl: string) {
  const access = quoteFileAccess(row);
  return { sourceKind: access.kind, referenceUrl: access.referenceUrl, authenticatedUrl: access.kind === 'canonical' ? canonicalUrl : null };
}
