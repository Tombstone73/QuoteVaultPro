import { useQuery } from "@tanstack/react-query";
import { useState, useEffect } from "react";

export interface SearchResult {
  id: string;
  title: string;
  subtitle?: string;
  url: string;
}

export interface GlobalSearchResults {
  customers: SearchResult[];
  contacts: SearchResult[];
  orders: SearchResult[];
  quotes: SearchResult[];
  invoices: SearchResult[];
  jobs: SearchResult[];
}

const EMPTY_RESULTS: GlobalSearchResults = {
  customers: [],
  contacts: [],
  orders: [],
  quotes: [],
  invoices: [],
  jobs: [],
};

async function fetchGlobalSearch(query: string, signal: AbortSignal): Promise<GlobalSearchResults> {
  const url = `/api/search?q=${encodeURIComponent(query)}`;
  const response = await fetch(url, {
    credentials: "include",
    signal,
  });

  if (!response.ok) throw new Error("Search failed");
  return response.json();
}

export function useGlobalSearch(query: string, debounceMs = 300) {
  const [debouncedQuery, setDebouncedQuery] = useState(query);

  // Debounce the query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
    }, debounceMs);

    return () => clearTimeout(timer);
  }, [query, debounceMs]);

  const { data, isLoading, error } = useQuery({
    queryKey: ["/api/search", debouncedQuery],
    queryFn: ({ signal }) => fetchGlobalSearch(debouncedQuery, signal),
    enabled: debouncedQuery.length >= 2,
    staleTime: 1000 * 60, // 1 minute
  });

  // Calculate total results count
  const totalResults = data
    ? Object.values(data).reduce((sum, arr) => sum + arr.length, 0)
    : 0;

  // Get first result for Enter key navigation
  const firstResult = data
    ? Object.values(data)
        .flat()
        .find((result) => result !== undefined) as SearchResult | undefined
    : undefined;

  return {
    results: data || EMPTY_RESULTS,
    isLoading,
    error,
    totalResults,
    firstResult,
  };
}
