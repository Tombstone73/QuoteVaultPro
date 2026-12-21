const QUOTE_SORT_KEYS = [
  "date", "quoteNumber", "customer", "total", "items", "source", "createdBy", "listLabel", "jobLabel",
] as const;

export type QuotesListSortKey = typeof QUOTE_SORT_KEYS[number];
type QuotesListSortDirection = "asc" | "desc";

export const QUOTE_PAGE_SIZES = [10, 25, 50, 100, 200] as const;

export type QuotesListPreferences = {
  stickySorting: boolean;
  sortKey: QuotesListSortKey;
  sortDirection: QuotesListSortDirection;
  pageSize: number;
  includeThumbnails: boolean;
};

export const DEFAULT_QUOTES_LIST_PREFERENCES: QuotesListPreferences = {
  stickySorting: false,
  sortKey: "date",
  sortDirection: "desc",
  pageSize: 25,
  includeThumbnails: false,
};

export function isQuotesListSortKey(value: string): value is QuotesListSortKey {
  return QUOTE_SORT_KEYS.some(key => key === value);
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function preferenceKey(scope: string) {
  return "titanos:quotes:list-preferences:v1:" + scope;
}

function validPageSize(size: unknown): size is number {
  return typeof size === "number" && Number.isInteger(size) && size >= 1 && size <= 200;
}

export function readQuotesListPreferences(scope: string, storage?: StorageLike): QuotesListPreferences {
  const defaults = { ...DEFAULT_QUOTES_LIST_PREFERENCES };
  try {
    const preferencesStorage = storage ?? window.localStorage;
    const saved = JSON.parse(preferencesStorage.getItem(preferenceKey(scope)) ?? "null") as Partial<QuotesListPreferences> | null;
    if (saved) {
      const stickySorting = saved.stickySorting === true;
      return {
        stickySorting,
        sortKey: stickySorting && saved.sortKey && isQuotesListSortKey(saved.sortKey) ? saved.sortKey : defaults.sortKey,
        sortDirection: stickySorting && saved.sortDirection === "asc" ? "asc" : defaults.sortDirection,
        pageSize: validPageSize(saved.pageSize) ? saved.pageSize : defaults.pageSize,
        includeThumbnails: saved.includeThumbnails === true,
      };
    }
    const legacyPageSize = Number(preferencesStorage.getItem("titan:list:internalQuotes:pageSize:" + scope));
    if (validPageSize(legacyPageSize)) defaults.pageSize = legacyPageSize;
  } catch {
    // Missing or unreadable browser preferences should never block the list.
  }
  return defaults;
}

export function persistQuotesListPreferences(scope: string, preferences: QuotesListPreferences, storage?: StorageLike) {
  const { sortKey, sortDirection, ...settings } = preferences;
  try {
    (storage ?? window.localStorage).setItem(preferenceKey(scope), JSON.stringify({
      ...settings,
      sortKey: settings.stickySorting ? sortKey : DEFAULT_QUOTES_LIST_PREFERENCES.sortKey,
      sortDirection: settings.stickySorting ? sortDirection : DEFAULT_QUOTES_LIST_PREFERENCES.sortDirection,
    }));
  } catch {
    // The current view still works when storage is unavailable.
  }
}
