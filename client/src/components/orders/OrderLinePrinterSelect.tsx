import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { orderDetailQueryKey } from "@/hooks/useOrders";
import type { OrderLinePrinterView } from "@shared/orderLinePrinter";

export function OrderLinePrinterSelect({ orderId, lineItemId, lineNumber, assignment }: {
  orderId: string;
  lineItemId: string;
  lineNumber: number;
  assignment: OrderLinePrinterView;
}) {
  const cache = useQueryClient();
  const { toast } = useToast();
  const save = useMutation({
    mutationFn: async (printerName: string) => {
      const response = await apiRequest("PATCH", `/api/orders/${orderId}/line-items/${lineItemId}/printer-assignment`, {
        stationKey: assignment.stationKey, printerName,
      });
      return await response.json() as { jobId: string | null };
    },
    onSuccess: async ({ jobId }) => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: orderDetailQueryKey(orderId) }),
        jobId ? cache.invalidateQueries({ queryKey: ["/api/production/jobs"] }) : Promise.resolve(),
      ]);
    },
    onError: (error: Error) => {
      toast({ title: "Could not save printer", description: error.message, variant: "destructive" });
      void cache.invalidateQueries({ queryKey: orderDetailQueryKey(orderId) });
    },
  });

  const { printerName, options, editable, block, runNumber } = assignment;
  if (!editable) {
    const label = block === "mixed" ? "Multiple printers" : printerName ?? "No printer assigned";
    const description = runNumber != null ? `${label} ? Combined Run ${runNumber}`
      : block === "multiple_jobs" || block === "mixed" ? `${label} ? See production jobs` : label;
    return <span className="block truncate text-xs text-muted-foreground" title={description}>
      {description}
    </span>;
  }

  return <select
    aria-label={`Printer for line ${lineNumber}`}
    title={printerName ?? "Select printer"}
    className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    value={printerName ?? ""}
    onChange={event => save.mutate(event.target.value)}
    disabled={save.isPending}
  >
    <option value="" disabled>Select printer</option>
    {printerName && !options.includes(printerName) && <option value={printerName} disabled>{printerName}</option>}
    {options.map(option => <option key={option} value={option}>{option}</option>)}
  </select>;
}
