import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { apiFetch } from "@/lib/queryClient";
import { apiUrl } from "@/lib/apiConfig";
import type { BridgeConnectionHealth } from "@shared/printBridgeConnection";

type PrintAgent = {
  id: string;
  status: string;
  name: string;
  machineLabel: string | null;
  connectionHealth?: BridgeConnectionHealth | null;
};

export function printAgentConnected(agent: Pick<PrintAgent, "status" | "connectionHealth">, after = 0, now = Date.now()) {
  const contact = Date.parse(agent.connectionHealth?.reportedAt ?? "");
  return agent.status === "active" && agent.connectionHealth?.state === "connected" &&
    contact > after && contact <= now + 5_000 && now - contact <= 90_000;
}

export function PrintBridgeConnection({ status, connectionHealth }: Pick<PrintAgent, "status" | "connectionHealth">) {
  return <div className="text-sm" role="status">
    <p className="font-medium">{printAgentConnected({ status, connectionHealth }) ? "Print Agent Connected" : "Print Agent Offline"}</p>
    <p className="text-xs text-muted-foreground">Last connection report {connectionHealth?.reportedAt ? new Date(connectionHealth.reportedAt).toLocaleString() : "unavailable"}</p>
  </div>;
}

export function PrintBridgeRecovery({ agent }: { agent: PrintAgent }) {
  const [open, setOpen] = useState(false);
  const [observed, setObserved] = useState<PrintAgent>(agent);
  const [attempt, setAttempt] = useState<{ after: number; start: boolean } | null>(null);
  const [feedback, setFeedback] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const workstation = agent.machineLabel || agent.name;
  const connected = attempt === null && (confirmed || !feedback) && printAgentConnected(observed);

  useEffect(() => {
    if (!open || !attempt) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + (attempt.start ? 50_000 : 8_000);
    const finish = (message: string) => { setAttempt(null); setFeedback(message); };
    async function check() {
      try {
        const response = await apiFetch("/api/local-bridge/admin/agents", { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Status unavailable");
        const body = await response.json() as { data: PrintAgent[] };
        const fresh = body.data.find(row => row.id === agent.id);
        if (controller.signal.aborted) return;
        if (fresh) setObserved(fresh);
        if (fresh && printAgentConnected(fresh, attempt!.after)) {
          setConfirmed(true);
          finish("");
          return;
        }
      } catch { /* An unavailable status request cannot confirm startup. */ }
      if (controller.signal.aborted) return;
      if (!attempt!.start || Date.now() >= deadline) finish("Still offline. Open PrintersHero Print Agent from the Windows Start menu on the paired computer.");
      else timer = setTimeout(check, 3_000);
    }
    const timeout = setTimeout(() => {
      controller.abort();
      finish("Connection could not be confirmed. Open PrintersHero Print Agent from the Windows Start menu on the paired computer.");
    }, deadline - Date.now());
    void check();
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(timeout); };
  }, [agent.id, attempt, open]);

  function launch() {
    setConfirmed(false);
    setFeedback("");
    setAttempt({ after: Math.max(Date.parse(observed.connectionHealth?.reportedAt ?? "") || 0, Date.now()), start: true });
  }

  return <>
    <Button size="sm" variant="outline" onClick={() => {
      setObserved(agent); setAttempt(null); setFeedback(""); setConfirmed(false); setOpen(true);
    }}>Check Connection</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent>
      <DialogHeader>
        <DialogTitle>{connected ? "Print Agent Connected" : "Print Agent Offline"}</DialogTitle>
        <DialogDescription>{connected ? "Your workstation is ready to print." : "Your print agent isn't responding. Start it on this computer to resume printing."}</DialogDescription>
      </DialogHeader>
      <p className="text-sm">Workstation <strong>{workstation}</strong>. If it’s elsewhere, open PrintersHero Print Agent on that computer.</p>
      {attempt?.start && <p role="status" className="text-sm">Starting Print Agent… Windows may ask to open PrintersHero Print Agent. Checking the connection to {workstation}.</p>}
      {feedback && <p role="status" className="text-sm">{feedback}</p>}
      <div className="flex flex-wrap gap-2">
        {!connected && (attempt
          ? <Button disabled>{attempt.start ? "Starting Print Agent…" : "Start Print Agent"}</Button>
          : <Button asChild><a href="printershero-print://start" onClick={launch}>{feedback ? "Try Again" : "Start Print Agent"}</a></Button>)}
        <Button disabled={Boolean(attempt)} variant="outline" onClick={() => {
          setFeedback(""); setConfirmed(false); setAttempt({ after: 0, start: false });
        }}>Check Connection</Button>
      </div>
      <details className="text-sm"><summary className="cursor-pointer font-medium">Need help?</summary>
        <ol className="list-decimal space-y-1 pl-5 pt-2">
          <li>Open the Windows Start menu on {workstation}.</li>
          <li>Search for PrintersHero Print Agent and open it.</li>
          <li>Return here and select Check Connection.</li>
        </ol>
        <p className="mt-2">Check the paper output before retrying a job whose result is uncertain.</p>
        <a className="mt-2 inline-block underline" href={apiUrl("/api/local-bridge/admin/traveler-print-agent-package")}>Download Latest Print Agent</a>
        <details className="mt-2"><summary className="cursor-pointer">View Diagnostics</summary>
          <PrintBridgeConnection status={observed.status} connectionHealth={observed.connectionHealth} />
          <p>Open the app’s log folder for more details.</p>
        </details>
      </details>
    </DialogContent></Dialog>
  </>;
}
