import { useIsMutating } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { hasProductionPrinterAssignment } from "@/components/production/PrinterMachineAssignment";
import { useCompleteProductionJob, useStartProductionTimer, useStopProductionTimer, type ProductionJobListItem } from "@/hooks/useProduction";

export function ProductionJobQueueActions({ job, selected, onView }: { job: ProductionJobListItem; selected: boolean; onView: () => void }) {
  const start = useStartProductionTimer(job.id);
  const stop = useStopProductionTimer(job.id);
  const complete = useCompleteProductionJob(job.id);
  const busy = useIsMutating({ mutationKey: ["production-job-action", job.id] }) > 0;
  const canComplete = job.status === "paused" || job.status === "in_progress";
  const status = ({ queued: "Queued", in_progress: "In Progress", paused: "Paused", done: "Completed" })[job.status] ?? job.status;
  function confirmMachine(action: "start" | "complete") {
    return hasProductionPrinterAssignment(job) || window.confirm(`No printer / machine is assigned yet. ${action === "start" ? "Start" : "Complete"} this job anyway?`);
  }

  return <div className="space-y-1" onClick={event => event.stopPropagation()}>
    <Badge variant={job.status === "paused" ? "outline" : "secondary"}>{status}</Badge>
    <div className="flex flex-wrap items-center gap-1">
      {(job.status === "queued" || job.status === "paused") && <Button type="button" size="sm" className="min-h-11"
        disabled={busy} onClick={() => { if (confirmMachine("start")) start.mutate(); }}>
        {job.status === "paused" ? "Resume" : "Start"}
      </Button>}
      {job.status === "in_progress" && <Button type="button" size="sm" className="min-h-11" variant="secondary"
        disabled={busy} onClick={() => stop.mutate()}>Pause</Button>}
      {canComplete && <Button type="button" size="sm" className="min-h-11" disabled={busy}
        onClick={() => { if (confirmMachine("complete")) complete.mutate({ skipProduction: false }); }}>Complete</Button>}
      <Button type="button" size="sm" className="min-h-11" variant="outline" aria-pressed={selected} onClick={onView}>View</Button>
    </div>
  </div>;
}
