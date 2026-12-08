import * as React from "react";
import { useState, useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import { useNavigationGuard } from "@/contexts/NavigationGuardContext";
import {
  Plus,
  ChevronLeft,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks/useAuth";
import { useAutomaticPolling } from "@/hooks/useAutomaticPolling";
import { useActiveOrganizationRole } from "@/hooks/useActiveOrganizationRole";
import { useInboundEmailIntakeSettings } from "@/hooks/useInboundEmailIntakeSettings";
import { useFilePrefixToolsStatus } from "@/hooks/useFilePrefixToolsStatus";
import { useOrgPreferences } from "@/hooks/useOrgPreferences";
import { useQuery } from "@tanstack/react-query";
import { ThemeToggle } from "@/components/ThemeToggle";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ROUTES } from "@/config/routes";
import { buildReferrer } from "@/lib/nav/smartBack";
import { SHIELD_LOGO_SRC } from "@/lib/branding";
import { filterNavByRole, NAV_CONFIG, type NavItemConfig, type NavSectionConfig } from "@/lib/titanNavigation";
import { apiFetch } from "@/lib/queryClient";
import { buildBadgeCounts, type OperationalSummaryBadgeData } from "@/lib/navBadgeCounts";
import { operationalBadgeEventMode } from "@/lib/operationalBadgeEvents";

export { filterNavByRole, NAV_CONFIG };
export type { NavItemConfig, NavSectionConfig };

// Helper to determine which section a path belongs to
function getSectionKeyForPath(pathname: string, sections: NavSectionConfig[]): string | null {
  for (const section of sections) {
    for (const item of section.items) {
      if (pathname === item.path || (item.path !== "/" && pathname.startsWith(item.path))) {
        return section.sectionKey;
      }
    }
  }
  return null;
}

// LocalStorage helpers for section collapse state
const STORAGE_KEY = "titan_sidebar_sections";

function loadSectionState(sections: NavSectionConfig[]): Record<string, boolean> {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      return JSON.parse(saved);
    }
  } catch (e) {
    console.warn("Failed to load sidebar section state:", e);
  }
  // Default: all sections open
  return sections.reduce((acc, section) => {
    acc[section.sectionKey] = true;
    return acc;
  }, {} as Record<string, boolean>);
}

function saveSectionState(state: Record<string, boolean>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.warn("Failed to save sidebar section state:", e);
  }
}

// ============================================================
// NAV ITEM COMPONENT
// ============================================================

interface NavItemProps {
  item: NavItemConfig;
  isCollapsed: boolean;
  badgeCount?: number;
}

function NavItem({ item, isCollapsed, badgeCount }: NavItemProps) {
  const Icon = item.icon;
  const location = useLocation();
  const hasBadgeSlot = item.badge && badgeCount !== undefined;

  // Active state: exact match or nested route prefix
  // Special case: /production should ONLY match exact /production, not /production/flatbed
  const isActiveCheck = (pathname: string) => {
    if (pathname === item.path) return true;
    if (item.path === "/production") return false; // Exact match only for Overview
    return item.path !== "/" && pathname.startsWith(item.path + "/");
  };

  const active = isActiveCheck(location.pathname);

  return (
    <Link
      to={item.path}
      state={{ referrer: buildReferrer(location) }}
      aria-current={active ? "page" : undefined}
      title={isCollapsed ? item.name : undefined}
      className={cn(
        "w-full flex items-center gap-3 rounded-titan-md px-3 py-1.5 text-sm font-medium transition-colors",
        "hover:bg-titan-bg-card-elevated hover:text-titan-text-primary",
        active
          ? "bg-titan-accent/10 text-titan-accent border-l-2 border-titan-accent"
          : "text-titan-text-secondary",
        isCollapsed && "justify-center px-2"
      )}
    >
      <Icon className="h-4 w-4 shrink-0" />
      {!isCollapsed && (
        <>
          <span className="min-w-0 flex-1 truncate text-left">{item.name}</span>
          {hasBadgeSlot && (
            <Badge variant={badgeCount > 0 ? "default" : "secondary"} className="ml-auto h-5 min-w-[20px] shrink-0 px-1.5 text-xs tabular-nums">
              {badgeCount ?? 0}
            </Badge>
          )}
        </>
      )}
    </Link>
  );
}

// ============================================================
// SECTION COMPONENT
// ============================================================

interface NavSectionProps {
  section: NavSectionConfig;
  isCollapsed: boolean;
  isExpanded: boolean;
  onToggle: () => void;
  badgeCounts: Record<string, number>;
}

function NavSection({ section, isCollapsed, isExpanded, onToggle, badgeCounts }: NavSectionProps) {
  const sectionId = `nav-section-${section.sectionKey}`;
  const ChevronIcon = isExpanded ? ChevronDown : ChevronRight;

  return (
    <div className="mb-1">
      {!isCollapsed && (
        <button
          type="button"
          onClick={onToggle}
          className={cn(
            "w-full flex items-center justify-between px-3 py-1.5 rounded-titan-md",
            "text-[10px] font-semibold uppercase tracking-widest text-titan-text-muted",
            "hover:bg-titan-bg-card-elevated/50 transition-colors",
            "focus:outline-none focus-visible:ring-2 focus-visible:ring-titan-accent"
          )}
          aria-expanded={isExpanded}
          aria-controls={sectionId}
        >
          <span>{section.section}</span>
          <ChevronIcon className="h-3 w-3" />
        </button>
      )}
      {isCollapsed && <div className="h-3" />}
      {isExpanded && (
        <div id={sectionId} className="space-y-0.5 px-2 mt-1">
          {section.items.map((item) => (
            <React.Fragment key={item.id}>
              {item.groupLabel && !isCollapsed && (
                <div className="px-3 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-widest text-titan-text-muted">
                  {item.groupLabel}
                </div>
              )}
              <NavItem
                item={item}
                isCollapsed={isCollapsed}
                badgeCount={item.badge ? badgeCounts[item.id] : undefined}
              />
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

// ============================================================
// OPERATIONAL SUMMARY RESPONSE SHAPE
// ============================================================

// ============================================================
// MAIN SIDEBAR COMPONENT
// ============================================================

interface TitanSidebarNavProps {
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
  /** The mobile drawer reuses this canonical sidebar rather than duplicating navigation data. */
  mobile?: boolean;
}

export function TitanSidebarNav({ isCollapsed = false, onToggleCollapse, mobile = false }: TitanSidebarNavProps) {
  const { allowed: automaticPollingAllowed } = useAutomaticPolling();
  const { user } = useAuth();
  const { activeOrgId, role, isApprover } = useActiveOrganizationRole({ enabled: Boolean(user) });
  const { preferences } = useOrgPreferences();
  const inboundEmailSettingsQuery = useInboundEmailIntakeSettings();
  const filePrefixToolsStatus = useFilePrefixToolsStatus(activeOrgId);
  const location = useLocation();
  const { guardedNavigate } = useNavigationGuard();
  const navPreferences = {
    ...preferences,
    inboundEmail: inboundEmailSettingsQuery.data,
    filePrefixToolsEnabled: filePrefixToolsStatus.data?.enabled === true,
  };
  const filteredSections = filterNavByRole(NAV_CONFIG, role, navPreferences, user?.isPlatformAdmin ?? false, user?.isPlatformDeveloper ?? false);

  const requireApproval = preferences?.quotes?.requireApproval === true;

  // Sidebar badge toggle — default ON (true when unset)
  const showBadges = preferences?.sidebar?.showOperationalBadges !== false;

  // Approvals badge (legacy single-item query — kept as separate query per existing pattern)
  const approvalsQuery = useQuery({
    queryKey: operationalBadgeEventMode ? ["operational-sidebar-approvals", activeOrgId] : ["/api/quotes/pending-approvals", "count", activeOrgId],
    queryFn: async () => {
      const res = await apiFetch("/api/quotes/pending-approvals/count");
      if (!res.ok) throw new Error(`Approval count request failed: ${res.status}`);
      return res.json() as Promise<{ count: number }>;
    },
    enabled: !operationalBadgeEventMode && showBadges && Boolean(activeOrgId) && isApprover && requireApproval,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchInterval: false,
  });

  const badgeStreamState = useQuery<boolean>({
    queryKey: ["operational-sidebar-stale", activeOrgId],
    enabled: false,
    initialData: false,
  });

  // Operational summary — single payload for all other sidebar badges
  const summaryQuery = useQuery({
    queryKey: operationalBadgeEventMode ? ["operational-sidebar-badges", activeOrgId] : ["/api/operational-summary", activeOrgId],
    queryFn: async () => {
      const res = await apiFetch("/api/operational-summary");
      if (!res.ok) throw new Error(`Operational counts request failed: ${res.status}`);
      const json = await res.json();
      if (!json.success || !json.data) throw new Error("Operational counts response is unavailable");
      return json.data as OperationalSummaryBadgeData;
    },
    enabled: !operationalBadgeEventMode && showBadges && Boolean(activeOrgId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    // Refresh counts every 2 minutes in the background — lightweight count queries,
    // stays within the 5-minute React Query cache TTL window.
    refetchInterval: !operationalBadgeEventMode && showBadges && automaticPollingAllowed ? 120_000 : false,
  });

  const badgeCounts = buildBadgeCounts(
    summaryQuery.isError ? undefined : summaryQuery.data,
    approvalsQuery.isError ? undefined : approvalsQuery.data?.count,
  );

  // Initialize section open/close state
  const [openSections, setOpenSections] = useState<Record<string, boolean>>(() => {
    const savedState = loadSectionState(filteredSections);
    // Auto-expand section containing current route
    const currentSectionKey = getSectionKeyForPath(location.pathname, filteredSections);
    if (currentSectionKey) {
      savedState[currentSectionKey] = true;
    }
    return savedState;
  });

  // Auto-expand section when route changes
  useEffect(() => {
    const currentSectionKey = getSectionKeyForPath(location.pathname, filteredSections);
    if (currentSectionKey) {
      setOpenSections((prev) => {
        // Only update if the section is currently closed
        if (!prev[currentSectionKey]) {
          const newState = { ...prev, [currentSectionKey]: true };
          saveSectionState(newState);
          return newState;
        }
        return prev;
      });
    }
  }, [location.pathname, filteredSections]);

  // Toggle section open/close
  const toggleSection = (sectionKey: string) => {
    setOpenSections((prev) => {
      const newState = { ...prev, [sectionKey]: !prev[sectionKey] };
      saveSectionState(newState);
      return newState;
    });
  };

  return (
    <aside
      data-testid={mobile ? "mobile-sidebar-navigation" : "desktop-sidebar-navigation"}
      data-navigation-variant={mobile ? "mobile" : "desktop"}
      className={cn(
        "h-full min-h-0 shrink-0 flex-col border-r border-titan-border-subtle bg-titan-bg-card",
        mobile ? "flex" : "hidden md:flex",
        "transition-all duration-200 ease-in-out",
        isCollapsed ? "w-16" : "w-64"
      )}
    >
      {operationalBadgeEventMode && showBadges && badgeStreamState.data === true && (
        <div role="status" className="px-3 py-1 text-xs text-muted-foreground">
          Badge counts reconnecting…
        </div>
      )}
      {/* Logo / Brand - ALWAYS rendered with consistent toggle location */}
      <div className={cn(
        "flex shrink-0 items-center border-b border-titan-border-subtle px-3 py-3",
        isCollapsed ? "justify-center" : "justify-between"
      )}>
        {/* Logo + App Name (clickable to toggle) */}
        <button
          type="button"
          onClick={onToggleCollapse}
          className={cn(
            "flex items-center gap-2 rounded-titan-md transition-all",
            "hover:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-titan-accent",
            isCollapsed && "justify-center group"
          )}
          title={isCollapsed ? "Expand sidebar" : "Printers Hero"}
          aria-label={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
        >
          <div className={cn(
            "h-8 w-8 shrink-0 rounded-titan-lg flex items-center justify-center transition-transform",
            isCollapsed && "group-hover:scale-110"
          )}>
            <img src={SHIELD_LOGO_SRC} alt="" className="h-8 w-8" aria-hidden="true" />
          </div>
          {!isCollapsed && (
            <span className="text-base font-semibold text-titan-text-primary">Printers Hero</span>
          )}
        </button>

        {/* Primary toggle button - visible when expanded */}
        {onToggleCollapse && !isCollapsed && (
          <button
            type="button"
            onClick={onToggleCollapse}
            className={cn(
              "inline-flex items-center justify-center w-8 h-8 shrink-0",
              "rounded-titan-md bg-titan-bg-card-elevated border border-titan-border-subtle",
              "text-titan-text-muted hover:text-titan-text-primary hover:bg-titan-bg-input",
              "transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-titan-accent"
            )}
            aria-label="Collapse sidebar"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* New Order Button */}
      <div className={cn("shrink-0 px-3 py-2", isCollapsed && "px-2")}>
        <Button
          onClick={() => guardedNavigate(ROUTES.orders.new)}
          className={cn(
            "w-full bg-titan-accent hover:bg-titan-accent/90 text-white font-medium shadow-titan-sm",
            "flex items-center justify-center gap-2",
            isCollapsed && "px-0"
          )}
          size={isCollapsed ? "icon" : "default"}
        >
          <Plus className="h-4 w-4" />
          {!isCollapsed && <span>New Order</span>}
        </Button>
      </div>

      {/* Navigation Sections */}
      <nav className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1" aria-label="Application navigation">
        {filteredSections.map((section) => (
          <NavSection
            key={section.section}
            section={section}
            isCollapsed={isCollapsed}
            isExpanded={openSections[section.sectionKey] ?? true}
            onToggle={() => toggleSection(section.sectionKey)}
            badgeCounts={showBadges ? badgeCounts : {}}
          />
        ))}
      </nav>

      {/* Footer */}
      <div className={cn(
        "flex shrink-0 items-center border-t border-titan-border-subtle px-3 pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))]",
        isCollapsed ? "justify-center" : "justify-between"
      )}>
        {!isCollapsed && (
          <span className="text-[10px] text-titan-text-muted">v1.0</span>
        )}
        <ThemeToggle />
      </div>
    </aside>
  );
}

export default TitanSidebarNav;
