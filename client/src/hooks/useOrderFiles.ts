import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { OrderAttachment, InsertOrderAttachment, UpdateOrderAttachment, JobFile, InsertJobFile } from "@shared/schema";
import { invalidateOrderListPreviews, orderDetailQueryKey, orderTimelineQueryKey } from "./useOrders";
import { normalizeOrderFileRows } from "@/lib/attachments/orderFileRows";
import { apiFetch } from "@/lib/queryClient";
import { invalidateCachedAssetUrl } from "@/lib/assetUrlCache";

// Enriched order attachment with user info and signed URLs
export type OrderFileWithUser = OrderAttachment & {
  uploadedByUser?: {
    id: string;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
  } | null;
  // Signed URLs from server (use these for display/download, not fileUrl)
  originalUrl?: string | null;
  thumbUrl?: string | null;
  previewUrl?: string | null;
  // Compatibility aliases used by getThumbSrc
  thumbnailUrl?: string | null;
  previewThumbnailUrl?: string | null;

  // When returned from /api/orders/:id/files, entries may include asset-backed items.
  // UI uses this discriminator to decide detach vs unlink behavior.
  __source?: 'attachment' | 'asset';
};

// Artwork summary response shape
export type OrderArtworkSummary = {
  front?: OrderAttachment | null;
  back?: OrderAttachment | null;
  other: OrderAttachment[];
};

// Job file with file details
export type JobFileWithDetails = JobFile & {
  file?: OrderAttachment | null;
};

// ============================================================
// ORDER FILES HOOKS
// ============================================================

/**
 * Fetch all files for an order with enriched user metadata
 */
export function useOrderFiles(orderId: string | undefined, options: { includeLineItems?: boolean } = {}) {
  const includeLineItems = options.includeLineItems === true;
  return useQuery<OrderFileWithUser[]>({
    queryKey: ['/api/orders', orderId, 'files', { includeLineItems }],
    queryFn: async () => {
      if (!orderId) return [];
      const endpoint = includeLineItems
        ? `/api/orders/${orderId}/attachments?includeLineItems=true`
        : `/api/orders/${orderId}/files`;
      const res = await fetch(endpoint, {
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Failed to fetch order files');
      const json = await res.json();

      const data = Array.isArray(json?.data) ? json.data : [];
      const assets = Array.isArray(json?.assets) ? json.assets : [];
      return normalizeOrderFileRows(data, assets) as unknown as OrderFileWithUser[];
    },
    enabled: !!orderId,
  });
}

/**
 * Fetch artwork summary (primary front/back artwork) for an order
 */
export function useOrderArtworkSummary(orderId: string | undefined) {
  return useQuery<OrderArtworkSummary>({
    queryKey: ['/api/orders', orderId, 'artwork-summary'],
    queryFn: async () => {
      if (!orderId) return { front: null, back: null, other: [] };
      const res = await fetch(`/api/orders/${orderId}/artwork-summary`, {
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Failed to fetch artwork summary');
      const json = await res.json();
      return json.data || { front: null, back: null, other: [] };
    },
    enabled: !!orderId,
  });
}

/**
 * Attach a file to an order (assumes file already uploaded to GCS)
 */
export function useAttachFileToOrder(orderId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: Partial<InsertOrderAttachment> & { fileName: string; fileUrl: string }) => {
      const res = await fetch(`/api/orders/${orderId}/files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(data),
      });

      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || 'Failed to attach file');
      }

      const json = await res.json();
      return json.data;
    },
    onSuccess: () => {
      // Invalidate order files query to refetch
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'files'] });
      void invalidateOrderListPreviews(queryClient, orderId);
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'artwork-summary'] });
      queryClient.invalidateQueries({ queryKey: orderTimelineQueryKey(orderId) });
    },
  });
}

/**
 * Update file metadata (role, side, isPrimary, description)
 */
export function useUpdateOrderFile(orderId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ fileId, updates }: { fileId: string; updates: UpdateOrderAttachment }) => {
      const res = await fetch(`/api/orders/${orderId}/files/${fileId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(updates),
      });

      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || 'Failed to update file');
      }

      const json = await res.json();
      return json.data || json;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'files'] });
      void invalidateOrderListPreviews(queryClient, orderId);
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'artwork-summary'] });
      queryClient.invalidateQueries({ queryKey: orderTimelineQueryKey(orderId) });
    },
  });
}

/**
 * Delete/detach a file from an order
 */
export function useDetachOrderFile(orderId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (fileId: string) => {
      const res = await fetch(`/api/orders/${orderId}/files/${fileId}`, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || 'Failed to delete file');
      }

      return true;
    },
    onSuccess: (_, fileId) => {
      invalidateCachedAssetUrl(fileId);
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'files'] });
      void invalidateOrderListPreviews(queryClient, orderId);
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'artwork-summary'] });
      queryClient.invalidateQueries({ queryKey: orderTimelineQueryKey(orderId) });
    },
  });
}

// ============================================================
// JOB FILES HOOKS
// ============================================================

/**
 * Fetch all files attached to a job
 */
export function useJobFiles(jobId: string | undefined) {
  return useQuery<JobFileWithDetails[]>({
    queryKey: ['/api/jobs', jobId, 'files'],
    queryFn: async () => {
      if (!jobId) return [];
      const res = await fetch(`/api/jobs/${jobId}/files`, {
        credentials: 'include',
      });
      if (!res.ok) throw new Error('Failed to fetch job files');
      const json = await res.json();
      return json.data || [];
    },
    enabled: !!jobId,
  });
}

/**
 * Attach an existing file to a job
 */
export function useAttachFileToJob(jobId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: Omit<InsertJobFile, 'jobId' | 'attachedByUserId'>) => {
      const res = await fetch(`/api/jobs/${jobId}/files`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(data),
      });

      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || 'Failed to attach file to job');
      }

      const json = await res.json();
      return json.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/jobs', jobId, 'files'] });
    },
  });
}

/**
 * Detach a file from a job
 */
export function useDetachJobFile(jobId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (fileId: string) => {
      const res = await fetch(`/api/jobs/${jobId}/files/${fileId}`, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || 'Failed to detach file from job');
      }

      return true;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/jobs', jobId, 'files'] });
    },
  });
}

// ============================================================
// ORDER LINE ITEM FILES HOOKS
// ============================================================

/**
 * Fetch all files for an order line item
 */
export function useOrderLineItemFiles(orderId: string | undefined, lineItemId: string | undefined) {
  return useQuery<{ data: OrderFileWithUser[]; assets: any[] }>({
    queryKey: ['/api/orders', orderId, 'line-items', lineItemId, 'files'],
    queryFn: async () => {
      if (!orderId || !lineItemId) return { data: [], assets: [] };
      const res = await apiFetch(`/api/orders/${orderId}/line-items/${lineItemId}/files`);
      if (!res.ok) throw new Error('Failed to fetch line item files');
      const json = await res.json();
      return {
        data: normalizeOrderFileRows(json.data || [], json.assets || []) as unknown as OrderFileWithUser[],
        assets: json.assets || [],
      };
    },
    enabled: !!orderId && !!lineItemId,
  });
}

/**
 * Attach a file to an order line item (assumes file already uploaded)
 */
export function useAttachFileToOrderLineItem(orderId: string, lineItemId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (params: { file: File; role?: string }) => {
      const formData = new FormData();
      formData.append('file', params.file);
      if (params.role) formData.append('role', params.role);

      const res = await fetch(`/api/orders/${orderId}/line-items/${lineItemId}/files`, {
        method: 'POST',
        credentials: 'include',
        body: formData,
      });

      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || 'Failed to attach file');
      }

      const json = await res.json();
      return json;
    },
    onSuccess: () => {
      // Invalidate relevant queries
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'line-items', lineItemId, 'files'] });
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'files'] });
      void invalidateOrderListPreviews(queryClient, orderId);
      queryClient.invalidateQueries({ queryKey: orderDetailQueryKey(orderId) });
    },
  });
}

/**
 * Delete a file from an order line item
 */
export function useDetachOrderLineItemFile(orderId: string, lineItemId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (fileId: string) => {
      const res = await fetch(`/api/orders/${orderId}/line-items/${lineItemId}/files/${fileId}`, {
        method: 'DELETE',
        credentials: 'include',
      });

      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || 'Failed to delete file');
      }

      return true;
    },
    onSuccess: (_, fileId) => {
      invalidateCachedAssetUrl(fileId);
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'line-items', lineItemId, 'files'] });
      queryClient.invalidateQueries({ queryKey: ['/api/orders', orderId, 'files'] });
      void invalidateOrderListPreviews(queryClient, orderId);
      queryClient.invalidateQueries({ queryKey: orderDetailQueryKey(orderId) });
    },
  });
}
