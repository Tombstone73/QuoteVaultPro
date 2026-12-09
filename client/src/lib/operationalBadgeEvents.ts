import type { QueryClient } from "@tanstack/react-query";
import { apiUrl } from "./apiConfig";
import { apiFetch } from "./queryClient";
import { notifySessionExpired } from "./authUtils";
import { applyOperationalBadgeEvent, BadgeSequence, type BadgeEvent } from "./operationalBadgeState";

export const operationalBadgeEventMode = import.meta.env.VITE_OPERATIONAL_BADGE_MODE === "events";
/** One connection per authenticated application shell, including its mobile sidebar. */
export function connectOperationalBadgeEvents(client: QueryClient, orgId: string): () => void {
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let failures = 0;
  const sequence = new BadgeSequence();
  let connectionId = 0;
  let lastConnect = 0;
  const connect = () => {
    if (closed) return;
    const currentConnection = ++connectionId;
    sequence.beginConnection();
    lastConnect = Date.now();
    source = new EventSource(apiUrl("/api/operational-summary/events"), { withCredentials: true });
    source.addEventListener("badge", (event) => {
      if (closed || currentConnection !== connectionId) return;
      let message: BadgeEvent;
      try { message = JSON.parse((event as MessageEvent).data); } catch { return; }
      if (message.organizationId !== orgId) return;
      if (message.kind === "stale") {
        client.setQueryData(["operational-sidebar-stale", orgId], true);
        return;
      }
      if (!sequence.accept(message)) return;
      failures = 0;
      applyOperationalBadgeEvent(client, orgId, message);
      client.setQueryData(["operational-sidebar-stale", orgId], false);
    });
    source.onerror = async () => {
      if (currentConnection !== connectionId) return;
      source?.close();
      source = undefined;
      client.setQueryData(["operational-sidebar-stale", orgId], true);
      if (closed) return;
      if (failures >= 3) {
        try {
          const auth = await apiFetch("/api/auth/session");
          if (auth.status === 401 || auth.status === 403 ||
              (auth.ok && (await auth.json()).authenticated !== true)) {
            closed = true;
            notifySessionExpired("badge-event");
            return;
          }
        } catch { /* Network may be temporarily unavailable. */ }
      }
      if (closed || currentConnection !== connectionId) return;
      const delay = Math.min(30_000, 1_000 * 2 ** Math.min(failures++, 5));
      retry = setTimeout(connect, delay + Math.floor(Math.random() * 500));
    };
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible" && Date.now() - lastConnect > 60_000) {
      source?.close();
      if (retry) clearTimeout(retry);
      connect();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);
  connect();
  return () => {
    closed = true;
    source?.close();
    if (retry) clearTimeout(retry);
    document.removeEventListener("visibilitychange", onVisibility);
    client.removeQueries({ queryKey: ["operational-sidebar-stale", orgId], exact: true });
  };
}
