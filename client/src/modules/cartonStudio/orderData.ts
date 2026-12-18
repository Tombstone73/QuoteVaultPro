import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ROUTES } from "@/config/routes";
import { api, scope } from "./api";
import type { User } from "@shared/cartonStudio/shared";

export type PackagingLink = {
  id: string;
  designId: string;
  revision: number;
  number: string;
  name: string;
  orderId: string | null;
  customerId: string | null;
  customer: string;
  orderNumber: string | null;
};
export type CartonOrder = {
  id: string;
  number: string;
  customerId: string | null;
  customer: string;
  lines: {
    id: string;
    description: string;
    materialId?: string | null;
    materialName?: string | null;
    width: number | null;
    height: number | null;
    quantity: number;
  }[];
  links: PackagingLink[];
};

type LinkAction =
  | { remove: PackagingLink }
  | ({ designId: string; revision: number } & (
      { orderId: string } | { customerId: string }
    ));

export function cartonKey(user: User, resource: string, ...args: string[]) {
  return [...scope(user), resource, ...args];
}

export function useCartonOrder(user: User, id?: string | null) {
  return useQuery({
    queryKey: cartonKey(user, "orders", id || ""),
    queryFn: () => {
      if (!id || id === "." || id === "..")
        throw new Error("Invalid order link.");
      return api<CartonOrder>("orders/" + encodeURIComponent(id));
    },
    enabled: !!id,
    staleTime: 0,
    retry: false,
  });
}

export function useAssociation(user: User) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (change: LinkAction) =>
      "remove" in change
        ? api("links/" + encodeURIComponent(change.remove.id), "DELETE")
        : api("links", "POST", change),
    onSuccess: async (_, change) => {
      const target = "remove" in change ? change.remove : change;
      await Promise.all([
        // Library customer and job filters include saved links.
        cache.invalidateQueries({ queryKey: cartonKey(user, "designs") }),
        cache.invalidateQueries({
          queryKey: cartonKey(user, "links", target.designId),
        }),
        "orderId" in target &&
          target.orderId &&
          cache.invalidateQueries({
            queryKey: cartonKey(user, "orders", target.orderId),
          }),
      ]);
    },
    retry: false,
  });
}

export function cartonHref(orderId: string, link?: PackagingLink) {
  const params = new URLSearchParams({ orderId });
  if (link) {
    params.set("designId", link.designId);
    params.set("revision", String(link.revision));
  }
  return ROUTES.cartonStudio + "?" + params;
}
