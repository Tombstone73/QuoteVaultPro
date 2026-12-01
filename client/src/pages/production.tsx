import { ProductionInkDialog } from "@/features/production/ProductionInkDialog";
import { useQueryClient } from '@tanstack/react-query';
import { productionJobMatchesSearch } from '@shared/productionQueueSearch';
import { Button } from '@/components/ui/button';
import { ProductionItemFocus } from "@/components/production/ProductionItemFocus";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Info, RefreshCw } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Page, PageHeader, ContentLayout } from "@/components/titan";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ROUTES } from "@/config/routes";
import { useProductionConfig, useProductionJobs, useProductionRuns, useRecentlyCompletedProductionJobs } from "@/hooks/useProduction";
import ProductionViewRenderer from "@/features/production/ProductionViewRenderer";
import { productionRunToBoardItem, productionRunMatchesSearch } from "@/lib/productionRuns";
import ProductionOverviewPage from "@/features/production/views/ProductionOverviewPage";
import {
  getProductionTabCountsWithRecentlyCompleted,
  filterProductionJobsForTab,
  persistProductionTab,
  persistProductionQueueControls,
  readPersistedProductionQueueControls,
  resolvePersistedProductionTab,
  type ProductionBoardTab,
  type ProductionQueueControls,
  type ProductionQueueSortBy,
  type ProductionQueueSortDirection,
  type ProductionStationPage,
} from "@/lib/productionBoard";

type ProductionStatus = ProductionBoardTab;
type ProductionModule = "overview" | "flatbed" | "roll" | "apparel";

function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debouncedValue, setDebouncedValue] = useState(value);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => setDebouncedValue(value), delayMs);
    return () => window.clearTimeout(timeoutId);
  }, [delayMs, value]);

  return value === "" ? value : debouncedValue;
}

function usePersistedProductionTab(station: ProductionStationPage) {
  const [status, setStatus] = useState<ProductionStatus>(() => resolvePersistedProductionTab(station));

  useEffect(() => {
    persistProductionTab(station, status);
  }, [station, status]);

  return [status, setStatus] as const;
}

function StatusTabLabel(props: { label: string; count: number }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span>{props.label}</span>
      <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-semibold leading-none text-muted-foreground">
        {props.count}
      </span>
    </span>
  );
}

function updateControls(
  current: ProductionQueueControls,
  patch: Partial<ProductionQueueControls>,
): ProductionQueueControls {
  return { ...current, ...patch };
}

export default function ProductionBoard() {
  const location = useLocation();
  const jobId = new URLSearchParams(location.search).get("jobId");
  return jobId ? <ProductionItemFocus jobId={jobId} /> : <ProductionBoardHome />;
}

function ProductionBoardHome() {
  const queryClient = useQueryClient();
  const { data: config, isLoading, error } = useProductionConfig();
  const location = useLocation();
  
  // Determine active module from URL (default to overview)
  const activeModule: ProductionModule = useMemo(() => {
    const path = location.pathname;
    if (path === "/production/flatbed") return "flatbed";
    if (path === "/production/roll") return "roll";
    if (path === "/production/apparel") return "apparel";
    return "overview";
  }, [location.pathname]);

  const [flatbedStatus, setFlatbedStatus] = usePersistedProductionTab("flatbed");
  const [rollStatus, setRollStatus] = usePersistedProductionTab("roll");
  const [flatbedControls, setFlatbedControls] = useState<ProductionQueueControls>(() => readPersistedProductionQueueControls("flatbed"));
  const [rollControls, setRollControls] = useState<ProductionQueueControls>(() => readPersistedProductionQueueControls("roll"));
  const enabledViews = config?.enabledViews ?? ["flatbed"];

  const activeStation = activeModule === "flatbed" || activeModule === "roll" ? activeModule : null;
  const status: ProductionStatus = activeModule === "roll" ? rollStatus : flatbedStatus;
  const setStatus = activeModule === "roll" ? setRollStatus : setFlatbedStatus;
  const controls = activeModule === "roll" ? rollControls : flatbedControls;
  const setControls = activeModule === "roll" ? setRollControls : setFlatbedControls;
  const [filterResetVersion, setFilterResetVersion] = useState(0);
  const debouncedSearch = useDebouncedValue(controls.search.trim(), 250);
  const hasImplementedEnabledView = activeStation ? enabledViews.includes(activeStation) : false;

  useEffect(() => {
    persistProductionQueueControls("flatbed", flatbedControls);
  }, [flatbedControls]);

  useEffect(() => {
    persistProductionQueueControls("roll", rollControls);
  }, [rollControls]);

  const { data: stationJobs, stationIssues, isLoading: jobsLoading, error: jobsError, refetch: refetchJobs, isFetching: jobsFetching } = useProductionJobs(
    activeStation
      ? {
          view: activeStation,
          sortBy: controls.sortBy,
          sortDirection: controls.sortDirection,
        }
      : undefined,
    { enabled: !!activeStation && !isLoading && !error && hasImplementedEnabledView },
  );

  const { data: recentlyCompletedJobs } = useRecentlyCompletedProductionJobs(
    activeStation ? { station: activeStation } : undefined,
    { enabled: !!activeStation && !isLoading && !error && hasImplementedEnabledView },
  );

  // Combined Runs are the canonical board containers for their member jobs.
  // Keep their query at the same level as the tab counters so a suppressed
  // member set cannot make the active board look empty.
  const { data: stationRuns, isLoading: runsLoading, error: runsError, refetch: refetchRuns, isFetching: runsFetching } = useProductionRuns(
    activeStation ? { station: activeStation } : undefined,
    { enabled: !!activeStation && !isLoading && !error && hasImplementedEnabledView },
  );

  const visibleRuns = useMemo(
    () => (stationRuns ?? []).filter(run => productionRunMatchesSearch(run, debouncedSearch)),
    [stationRuns, debouncedSearch],
  );

  const stationBoardItems = useMemo(
    () => [
      ...(stationRuns ?? []).map(productionRunToBoardItem),
      ...(stationJobs ?? []),
    ],
    [stationJobs, stationRuns],
  );

  const tabCounts = useMemo(
    () => getProductionTabCountsWithRecentlyCompleted(stationBoardItems, recentlyCompletedJobs?.length ?? 0),
    [recentlyCompletedJobs?.length, stationBoardItems],
  );

  const visibleJobs = useMemo(() => (stationJobs ?? []).filter(job => productionJobMatchesSearch(job, debouncedSearch)), [stationJobs, debouncedSearch]);
  const matchingItems = useMemo(() => [...visibleRuns.map(productionRunToBoardItem), ...visibleJobs], [visibleRuns, visibleJobs]);
  const matchingStatusCount = filterProductionJobsForTab(matchingItems, status).length;
  const clearFilters = () => {
    setStatus('all'); setControls(current => updateControls(current, { search: '' }));
    setFilterResetVersion(value => value + 1);
  };
  const stationToolbar = activeStation ? (
    <div className="flex flex-wrap items-center gap-2" aria-label="Production queue controls">
      <Tabs value={status} onValueChange={(value) => setStatus(value as ProductionBoardTab)}>
        <TabsList className="h-auto flex-wrap justify-start">
          <TabsTrigger value="all"><StatusTabLabel label="All" count={tabCounts.all} /></TabsTrigger>
          <TabsTrigger value="queued"><StatusTabLabel label="Queued" count={tabCounts.queued} /></TabsTrigger>
          <TabsTrigger value="in_progress"><StatusTabLabel label="In Progress" count={tabCounts.in_progress} /></TabsTrigger>
          <TabsTrigger value="paused"><StatusTabLabel label="Paused" count={tabCounts.paused} /></TabsTrigger>
          <TabsTrigger value="done"><StatusTabLabel label="Completed" count={tabCounts.done} /></TabsTrigger>
        </TabsList>
      </Tabs>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <Input
          value={controls.search}
          onChange={(event) => setControls((current) => updateControls(current, { search: event.target.value }))}
          placeholder="Search order, customer, product, media"
          className="h-9 min-w-40 flex-1 bg-titan-bg-card border-titan-border-subtle"
          aria-label="Search production queue"
        />
        <Select
          value={controls.sortBy}
          onValueChange={(value) => setControls((current) => updateControls(current, { sortBy: value as ProductionQueueSortBy }))}
        >
          <SelectTrigger className="h-9 w-auto bg-titan-bg-card border-titan-border-subtle">
            <SelectValue placeholder="Sort by" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="newest">Newest</SelectItem>
            <SelectItem value="oldest">Oldest</SelectItem>
            <SelectItem value="due_date">Due date</SelectItem>
            <SelectItem value="customer">Customer</SelectItem>
            <SelectItem value="priority">Priority</SelectItem>
            <SelectItem value="status">Status</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={controls.sortDirection}
          onValueChange={(value) => setControls((current) => updateControls(current, { sortDirection: value as ProductionQueueSortDirection }))}
        >
          <SelectTrigger className="h-9 w-auto bg-titan-bg-card border-titan-border-subtle">
            <SelectValue placeholder="Direction" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="asc">Asc</SelectItem>
            <SelectItem value="desc">Desc</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <Button type="button" size="sm" variant={controls.search || status !== "all" ? "outline" : "ghost"} onClick={clearFilters}>
        Clear Filters
      </Button>
      <Button type="button" size="icon" variant="outline" aria-label="Refresh work" title="Refresh work"
        disabled={jobsFetching || runsFetching} onClick={() => {
          void Promise.all([refetchJobs(), refetchRuns(),
            queryClient.invalidateQueries({ queryKey: ["/api/production/jobs/recently-completed"] }),
            queryClient.invalidateQueries({ queryKey: ["/api/operational-summary"] }),
          ]);
        }}>
        <RefreshCw aria-hidden="true" />
      </Button>
      <ProductionInkDialog station={activeStation} />
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" size="icon" variant="ghost" aria-label="About production counts" title="About production counts">
            <Info aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="space-y-2 text-sm" align="end">
          <p>Counts cover the same unfiltered work as the sidebar. A Combined Run counts once.</p>
          <p>Badges count jobs before search or printer filters. Completed shows the last 7 days.</p>
          {debouncedSearch && status !== "done" && <p>{matchingStatusCount} work units match the current search and status.</p>}
          {(jobsError || runsError) && <p>Counts may be incomplete until station data loads.</p>}
        </PopoverContent>
      </Popover>
    </div>
  ) : null;

  // OVERVIEW MODULE - Render without Page/PageHeader wrapper (uses own internal structure)
  if (activeModule === "overview") {
    return <ProductionOverviewPage />;
  }

  // OTHER MODULES - Render with Page/PageHeader wrapper
  return (
    <Page maxWidth="full">
      <PageHeader
        title={activeModule === "flatbed" ? "Flatbed Production" : activeModule === "roll" ? "Roll Production" : "Apparel Production"}
        className="mb-3"
      />

      <ContentLayout>
        {activeStation && (
          <div className="min-w-0 space-y-3">
            {hasImplementedEnabledView && !isLoading && !error && stationToolbar}
            {runsError && (
              <p role="alert" className="text-sm text-destructive">Unable to load Combined Runs. The displayed queue may be incomplete; refresh to retry.</p>
            )}
            {stationIssues?.length ? (
              <div role="alert" className="rounded-md border border-destructive p-3 text-sm">
                Production ownership needs attention. These records cannot be counted as actionable:
                <ul>{stationIssues.map(issue => <li key={issue.jobId}>Job {issue.jobId}: {issue.reason}</li>)}</ul>
              </div>
            ) : null}
            {isLoading || jobsLoading || runsLoading ? (
              <Card><CardContent className="p-4 text-sm text-muted-foreground">Loading production…</CardContent></Card>
            ) : error || jobsError ? (
              <Card><CardContent className="p-4 text-sm text-destructive">
                {error ? "Failed to load production config." : "Failed to load production jobs."}
              </CardContent></Card>
            ) : !hasImplementedEnabledView ? (
              <Card><CardContent className="space-y-2 p-4 text-sm">
                <p>{activeStation === "flatbed" ? "Flatbed" : "Roll"} production is disabled.</p>
                <Link className="underline" to={ROUTES.settings.production}>Go to Production Settings</Link>
              </CardContent></Card>
            ) : (
              <ProductionViewRenderer viewKey={activeStation} status={status} jobs={visibleJobs} runs={visibleRuns}
                runsError={runsError} queueSearch={debouncedSearch} filterResetVersion={filterResetVersion} />
            )}
          </div>
        )}
        {/* Apparel module (placeholder) */}
        {activeModule === "apparel" && (
          <Card>
            <CardContent className="p-8 text-center">
              <h3 className="text-lg font-semibold mb-2">Apparel Printing Module</h3>
              <p className="text-muted-foreground">Production workflow for apparel printing coming soon...</p>
            </CardContent>
          </Card>
        )}
      </ContentLayout>
    </Page>
  );
}
