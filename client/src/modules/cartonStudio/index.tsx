import { useState, useEffect } from "react";
import {
  useWorkspaceDom,
  useWorkspaceSearchParams,
} from "@/contexts/WorkspaceContext";
import { useWorkspaceTitle } from "@/features/workspaces/WorkspaceTitle";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { api, scope, useCartonAccess } from "./api";
import { Failure, Loading, messageOf } from "./controls";
import Studio from "./Studio";
import "./shell.css";

export default function CartonStudioPage() {
  const access = useCartonAccess();
  const [params] = useWorkspaceSearchParams();
  const { active } = useWorkspaceDom();
  const [focus, setFocus] = useState(false);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState("");
  const cache = useQueryClient();
  useWorkspaceTitle("Carton Studio");
  useEffect(() => {
    if (!focus || !active) return;
    const exit = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector("dialog[open]")
      )
        setFocus(false);
    };
    window.addEventListener("keydown", exit);
    return () => window.removeEventListener("keydown", exit);
  }, [focus, active]);
  const result = access.data;
  async function changeAccess() {
    if (!result) return;
    try {
      setError("");
      setChanging(true);
      const enabled = !result.enabled;
      await api("access", "PUT", { enabled });
      const key = scope(result.user);
      cache.setQueryData([...key, "access"], { ...result, enabled });
      await cache.invalidateQueries({ queryKey: key, refetchType: "none" });
      if (!enabled) setFocus(false);
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setChanging(false);
    }
  }
  const toggle = result?.user.role === "admin" && (
    <div className="cs-access">
      <Button
        variant="outline"
        size="sm"
        disabled={changing}
        onClick={changeAccess}
      >
        {result.enabled ? "Disable" : "Enable"} Carton Studio for{" "}
        {result.user.organization}
      </Button>
      {error && <Failure message={error} />}
    </div>
  );
  const orderId = params.get("orderId");
  const designId = params.get("designId");
  const revision = params.get("revision");
  return (
    <div className={"carton-native" + (active && focus ? " cs-maximized" : "")}>
      {access.error ? (
        <div className="ui-centered">
          <Failure message={messageOf(access.error)} />
          <Button onClick={() => access.refetch()}>Retry</Button>
        </div>
      ) : !result ? (
        access.fetchStatus === "idle" ? (
          <p className="p-4">Carton Studio requires staff access.</p>
        ) : (
          <Loading />
        )
      ) : !result.enabled ? (
        <div className="ui-centered flex-col">
          Carton Studio is disabled for {result.user.organization}.{toggle}
        </div>
      ) : (
        <Studio
          key={JSON.stringify([
            ...scope(result.user),
            orderId,
            designId,
            revision,
          ])}
          user={result.user}
          orderId={orderId}
          designId={designId}
          revision={revision}
          focus={focus}
          onFocus={() => setFocus(!focus)}
          accessControl={toggle}
        />
      )}
    </div>
  );
}
