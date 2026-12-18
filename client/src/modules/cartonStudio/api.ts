import { useQuery } from "@tanstack/react-query";
import { useActiveOrganizationRole } from "@/hooks/useActiveOrganizationRole";
import { useAuth } from "@/hooks/useAuth";
import { apiFetch } from "@/lib/queryClient";
import type { User } from "@shared/cartonStudio/shared";

export type Access = { enabled: boolean; user: User };
export async function api<T>(
  path: string,
  method: "POST" | "PUT" | "PATCH" | "DELETE" | "GET" = "GET",
  data?: unknown,
): Promise<T> {
  const response = await apiFetch("/api/mini-apps/carton-studio/" + path, {
    method,
    ...(data === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        }),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok || !value.success)
    throw new Error(
      value.error || value.message || "Carton Studio request failed.",
    );
  return value.data as T;
}
export type Api = typeof api;
export function scope(user: User) {
  return ["carton-studio", user.orgId, user.id] as const;
}
export function useCartonAccess() {
  const { activeOrgId, isInternalUser } = useActiveOrganizationRole();
  const { user } = useAuth();
  return useQuery({
    queryKey: ["carton-studio", activeOrgId, user?.id, "access"],
    queryFn: async () => {
      const access = await api<Access>("access");
      if (access.user.orgId !== activeOrgId || access.user.id !== user?.id)
        throw new Error("Active organization changed. Refresh the page.");
      return access;
    },
    enabled: Boolean(activeOrgId && user?.id && isInternalUser),
    staleTime: 60_000,
    retry: false,
  });
}
