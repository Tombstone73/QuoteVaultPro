import { DEFAULT_QUOTES_LIST_PREFERENCES, persistQuotesListPreferences, readQuotesListPreferences } from "./quotesListPreferences";

const scope = "org_organization:user_staff";

beforeEach(() => localStorage.clear());

it("loads the existing tenant and user page size until a Quotes preference has been saved", () => {
  localStorage.setItem("titan:list:internalQuotes:pageSize:" + scope, "50");
  expect(readQuotesListPreferences(scope)).toEqual({ ...DEFAULT_QUOTES_LIST_PREFERENCES, pageSize: 50 });
});

it("restores the stored quote sort and independent display choices only in their own scope", () => {
  const selected = { ...DEFAULT_QUOTES_LIST_PREFERENCES, stickySorting: true, sortKey: "jobLabel" as const,
    sortDirection: "asc" as const, pageSize: 10, includeThumbnails: true };
  persistQuotesListPreferences(scope, selected);
  expect(readQuotesListPreferences(scope)).toEqual(selected);
  expect(readQuotesListPreferences("org_another:user_staff")).toEqual(DEFAULT_QUOTES_LIST_PREFERENCES);
  expect(readQuotesListPreferences("org_organization:user_another")).toEqual(DEFAULT_QUOTES_LIST_PREFERENCES);
});

it("clears the remembered sort when sticky sorting is disabled and retains display settings", () => {
  persistQuotesListPreferences(scope, { ...DEFAULT_QUOTES_LIST_PREFERENCES, stickySorting: false, sortKey: "total",
    sortDirection: "asc", pageSize: 100, includeThumbnails: true });
  expect(readQuotesListPreferences(scope)).toEqual({ ...DEFAULT_QUOTES_LIST_PREFERENCES, pageSize: 100, includeThumbnails: true });
});

it("falls back to the canonical quote sort when a sort field is unsupported", () => {
  localStorage.setItem("titanos:quotes:list-preferences:v1:" + scope, JSON.stringify({
    stickySorting: true, sortKey: "orderNumber", sortDirection: "invalid", pageSize: 210,
  }));
  expect(readQuotesListPreferences(scope)).toEqual({ ...DEFAULT_QUOTES_LIST_PREFERENCES, stickySorting: true });
});
