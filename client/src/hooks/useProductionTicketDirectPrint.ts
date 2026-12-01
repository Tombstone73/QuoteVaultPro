import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { directPrintRecoveryGuidance, directPrintStatusLabel, type DirectPrintJobStatus } from "@shared/directPrintJobStatus";
import type { ItemTagDestination } from "@shared/itemTagDirectPrint";
import {
  productionTicketSnapshotSchema, type ProductionTicketPrintRequest, type ProductionTicketSnapshot,
} from "@shared/productionTicketDirectPrint";
import { useAuth } from "@/hooks/useAuth";
import { apiFetch } from "@/lib/queryClient";
import type { StationPrinterController } from "./useStationPrinter";

async function printThumbnail(source: string) {
  const image = new Image();
  image.src = source;
  await image.decode();
  const scale = Math.min(1, 320 / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not prepare the ticket thumbnail. Use Browser Print.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.8);
}

async function freezeTicket(snapshot: ProductionTicketSnapshot) {
  const artworkSets = await Promise.all(snapshot.artworkSets.map(async set => ({
    ...set,
    artwork: await Promise.all(set.artwork.map(async art => ({
      ...art, thumbnail: art.thumbnail ? await printThumbnail(art.thumbnail) : undefined,
    }))),
  })));
  const ticket = productionTicketSnapshotSchema.safeParse({ ...snapshot, artworkSets });
  if (!ticket.success) throw new Error("This ticket exceeds the direct print limits. Use Browser Print.");
  return ticket.data;
}

async function readPrintData<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await apiFetch(path, { signal });
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error(body.error || "Print service unavailable.");
  return body.data as T;
}

type Receipt = { id: string; status: string; lastError: string | null };

export function useProductionTicketDirectPrint(jobId: string | undefined, printer: StationPrinterController) {
  const { user } = useAuth();
  const sending = useRef(false);
  const request = useRef<ProductionTicketPrintRequest | null>(null);
  const defaultedPrinter = useRef(false);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const destinations = useQuery<ItemTagDestination[]>({
    queryKey: ["production-ticket-destinations", user?.id, user?.lastActiveOrgId], enabled: Boolean(jobId),
    queryFn: ({ signal }) => readPrintData<ItemTagDestination[]>("/api/direct-print/production-ticket-destinations", signal),
    staleTime: 0, retry: false,
  });
  const printers = destinations.data ?? [];
  const available = printers.find(item => item.available);
  const selected = printers.find(item => item.id === printer.selectedProfileId);
  useEffect(() => {
    if (printer.isLoading || !destinations.data || defaultedPrinter.current) return;
    defaultedPrinter.current = true;
    if (!selected?.available && available) printer.selectPrinterProfile(available.id);
  }, [available, destinations.data, printer, selected]);
  const destination = selected?.available ? selected : undefined;
  const status = useQuery<DirectPrintJobStatus[]>({
    queryKey: ["production-ticket-print-status", user?.lastActiveOrgId, receipt?.id],
    queryFn: async ({ signal }) => {
      const result = await readPrintData<DirectPrintJobStatus[]>(`/api/direct-print/jobs/status?ids=${encodeURIComponent(receipt?.id ?? "")}`, signal);
      const job = result.find(item => item.id === receipt?.id);
      if (!job) throw new Error("Print status is unavailable.");
      return [job];
    },
    enabled: Boolean(receipt),
    retry: false,
    refetchInterval: query => query.state.data?.some(job => ["submitted", "failed"].includes(job.status)) ? false : 2500,
  });
  const diagnosed = status.data?.[0];
  const current = diagnosed ?? receipt;
  const claimExpired = Boolean(diagnosed?.claimedAt && ["claimed", "rendering"].includes(diagnosed.status)
    && status.dataUpdatedAt - Date.parse(diagnosed.claimedAt) > 120_000);
  const unknown = status.isError || claimExpired;
  const printerMessage = destinations.isFetching ? "Checking paired printers…"
    : destinations.isError ? "Could not check paired printers. Refresh printers or use Browser Print."
    : selected?.unavailableReason ?? (!printers.length ? "No compatible Production Ticket printer is configured. Browser Print is available."
      : destination ? [destination.agentName, destination.queueName, destination.location].filter(Boolean).join(" · ")
      : available ? "Select a paired printer for Direct Print." : "No paired printer is available. Check Settings → Printers or use Browser Print.");

  async function submit(snapshot: ProductionTicketSnapshot) {
    if (!jobId || (!destination && !request.current) || sending.current || receipt) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!request.current && destination) {
        request.current = { requestKey: crypto.randomUUID(), destinationId: destination.id, ticket: await freezeTicket(snapshot) };
      }
      const pending = request.current;
      if (!pending) return;
      const response = await apiFetch(`/api/production/jobs/${encodeURIComponent(jobId)}/direct-print/ticket`, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": pending.requestKey },
        body: JSON.stringify(pending),
      });
      const body = await response.json();
      if (!response.ok) {
        if (response.status < 500 && response.status !== 408 && response.status !== 409 && response.status !== 429) request.current = null;
        // A printer rejection precedes enqueue. A conflict involving a reused
        // request key can be ambiguous and must retain the original key.
        if (response.status === 409 && !String(body.error).includes("different print")) request.current = null;
        throw new Error(body.error || "Could not submit the ticket.");
      }
      if (typeof body.data?.id !== "string" || typeof body.data?.status !== "string") {
        throw new Error("The print queue response could not be confirmed.");
      }
      setReceipt(body.data);
      setUncertain(false);
    } catch (failure) {
      setUncertain(Boolean(request.current));
      setError((failure instanceof Error ? failure.message : "Could not confirm submission.")
        + (request.current ? " Retry this submission to keep the same print request." : ""));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return {
    destination, printerMessage, busy, receipt, uncertain, submit,
    refreshPrinters: destinations.refetch,
    hasError: Boolean(error || unknown || current?.status === "failed"),
    feedback: error ?? (unknown ? "Unknown print status. Check the agent and Windows queue before printing again."
      : current ? [directPrintStatusLabel(current.status), current.lastError, directPrintRecoveryGuidance(current.status)].filter(Boolean).join(" · ") : null),
    canPrepareAnother: unknown || Boolean(current && ["submitted", "failed"].includes(current.status)),
    prepareAnother() { request.current = null; setReceipt(null); setError(null); setUncertain(false); },
  };
}
