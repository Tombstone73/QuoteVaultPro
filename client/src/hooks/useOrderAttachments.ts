import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  invalidateOrderListPreviews,
  orderDetailQueryKey,
  ordersListQueryKey,
  orderTimelineQueryKey,
} from "@/hooks/useOrders";
import { invalidateCachedAssetUrl } from "@/lib/assetUrlCache";

export const orderAttachmentsApiPath = (orderId: string) => `/api/orders/${orderId}/attachments`;
export const orderAttachmentsQueryKey = (orderId: string) => [orderAttachmentsApiPath(orderId)] as const;

export function useDeleteOrderAttachment(orderId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (attachmentId: string) => {
      const response = await fetch(`${orderAttachmentsApiPath(orderId)}/${attachmentId}`, {
        method: "DELETE",
        credentials: "include",
      });

      if (!response.ok) {
        const json = await response.json().catch(() => ({}));
        throw new Error(json.error || "Failed to delete attachment");
      }

      return true;
    },
    onSuccess: (_, attachmentId) => {
      invalidateCachedAssetUrl(attachmentId);
      queryClient.invalidateQueries({ queryKey: orderAttachmentsQueryKey(orderId) });
      queryClient.invalidateQueries({ queryKey: orderDetailQueryKey(orderId) });
      queryClient.invalidateQueries({ queryKey: orderTimelineQueryKey(orderId) });
      queryClient.invalidateQueries({ queryKey: ordersListQueryKey() });
      void invalidateOrderListPreviews(queryClient, orderId);
    },
  });
}
