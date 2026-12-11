export type NavigationGuardTarget = string | number;
export type NavigationGuardFn = (targetPath: string) => string | boolean;

export type DeparturePrompt = {
  message: string;
  stayLabel: string;
  leaveLabel: string;
  saveLabel: string;
};
export type NavigationGuardOptions = { save?: () => Promise<void>; departure?: DeparturePrompt };
export type NavigationGuardScope = NavigationGuardOptions & { workspaceId?: string; isWorkspaceActive?: () => boolean };

export type NavigationGuardEntry = NavigationGuardScope & {
  id: number;
  label: string;
  guard: NavigationGuardFn;
  shouldBlock: () => boolean;
};

export type NavigationGuardEntryDiagnostic = {
  id: number;
  label: string;
  shouldBlockResult: boolean;
  workspaceId?: string;
  workspaceActive?: boolean;
};

export type NavigationGuardDiagnostics = {
  registeredGuardCount: number;
  guards: NavigationGuardEntryDiagnostic[];
  activeGuardLabels: string[];
};

export type NavigationGuardDecision =
  | {
      allowed: true;
      targetPath: string;
      activeGuardIds: number[];
      confirmedGuardIds: number[];
    }
  | {
      allowed: false;
      targetPath: string;
      activeGuardIds: number[];
      blockedGuardId: number;
      confirmedGuardIds: number[];
      message: string;
    };

export const DEFAULT_UNSAVED_CHANGES_MESSAGE =
  "You have unsaved changes. Are you sure you want to leave?";

export function normalizeNavigationTarget(
  to: NavigationGuardTarget,
  origin = typeof window === "undefined" ? undefined : window.location.origin,
): string {
  if (typeof to === "number") return `history:${to}`;
  if (!origin) return to;

  try {
    const url = new URL(to, origin);
    if (url.origin === origin) {
      return `${url.pathname}${url.search}${url.hash}`;
    }
  } catch {
    // Relative route strings such as "../orders" are valid navigate targets.
  }

  return to;
}

export function createNavigationGuardRegistry() {
  let entries: NavigationGuardEntry[] = [];
  let nextId = 1;
  const listeners = new Set<() => void>();
  const notifyGuardChanged = () => listeners.forEach(listener => listener());
  const subscribeGuards = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

  function registerGuard(guard: NavigationGuardFn, shouldBlock: () => boolean, label = "anonymous", workspace?: NavigationGuardScope): () => void {
    const entry: NavigationGuardEntry = {
      id: nextId,
      label,
      guard,
      shouldBlock,
      ...workspace,
    };
    nextId += 1;
    entries = [...entries, entry];
    notifyGuardChanged();

    return () => {
      entries = entries.filter((registered) => registered.id !== entry.id);
      notifyGuardChanged();
    };
  }

  function getEntries(): NavigationGuardEntry[] {
    return entries;
  }

  function getBlockingEntries(workspaceId?: string): NavigationGuardEntry[] {
    return entries.filter((entry) => {
      // A local transition checks its owner. Leaving the whole host protects every dirty editor.
      if (entry.workspaceId && workspaceId && entry.workspaceId !== workspaceId) return false;
      try {
        return entry.shouldBlock();
      } catch (error) {
        console.error("[NavigationGuard] shouldBlock threw; treating guard as active", {
          guardId: entry.id,
          error,
        });
        return true;
      }
    });
  }

  function isGuardActive(workspaceId?: string): boolean {
    return getBlockingEntries(workspaceId).length > 0;
  }

  function getDiagnostics(): NavigationGuardDiagnostics {
    const guards = entries.map((entry) => {
      let shouldBlockResult = false;
      try {
        shouldBlockResult = entry.shouldBlock();
      } catch (error) {
        console.error("[NavigationGuard] shouldBlock threw during diagnostics; treating guard as active", {
          guardId: entry.id,
          label: entry.label,
          error,
        });
        shouldBlockResult = true;
      }

      return {
        id: entry.id,
        label: entry.label,
        shouldBlockResult,
        ...(entry.workspaceId ? { workspaceId: entry.workspaceId, workspaceActive: entry.isWorkspaceActive?.() ?? true } : {}),
      };
    });

    return {
      registeredGuardCount: entries.length,
      guards,
      activeGuardLabels: guards.filter((guard) => guard.shouldBlockResult).map((guard) => guard.label),
    };
  }

  function decideNavigation(
    to: NavigationGuardTarget,
    confirm: (message: string) => boolean,
    origin?: string,
    workspaceId?: string,
  ): NavigationGuardDecision {
    const targetPath = normalizeNavigationTarget(to, origin);
    const blockingEntries = getBlockingEntries(workspaceId);
    const activeGuardIds = blockingEntries.map((entry) => entry.id);
    const confirmedGuardIds: number[] = [];

    for (const entry of blockingEntries) {
      let result: string | boolean;
      try {
        result = entry.guard(targetPath);
      } catch (error) {
        console.error("[NavigationGuard] guard threw; blocking navigation", {
          guardId: entry.id,
          targetPath,
          error,
        });
        result = DEFAULT_UNSAVED_CHANGES_MESSAGE;
      }

      if (!result) continue;

      const message = result === true ? DEFAULT_UNSAVED_CHANGES_MESSAGE : result;
      if (!confirm(message)) {
        return {
          allowed: false,
          targetPath,
          activeGuardIds,
          blockedGuardId: entry.id,
          confirmedGuardIds,
          message,
        };
      }

      confirmedGuardIds.push(entry.id);
    }

    return {
      allowed: true,
      targetPath,
      activeGuardIds,
      confirmedGuardIds,
    };
  }

  return {
    subscribeGuards,
    notifyGuardChanged,
    registerGuard,
    getEntries,
    getBlockingEntries,
    getDiagnostics,
    isGuardActive,
    decideNavigation,
  };
}
