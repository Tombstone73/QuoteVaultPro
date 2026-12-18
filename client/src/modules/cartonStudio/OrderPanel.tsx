import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Link2 } from "lucide-react";
import { WorkspaceLink } from "@/contexts/WorkspaceContext";
import { useDebouncedValue } from "@/hooks/useCustomerSearch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Row, User } from "@shared/cartonStudio/shared";
import { api, useCartonAccess } from "./api";
import {
  cartonHref,
  cartonKey,
  useAssociation,
  useCartonOrder,
  type CartonOrder,
} from "./orderData";
import { Unlink } from "./Unlink";

export default function OrderPanel({ orderId }: { orderId: string }) {
  const access = useCartonAccess();
  if (access.isError)
    return (
      <p role="alert" className="text-xs">
        Unable to check Carton Studio access.
      </p>
    );
  if (!access.data && access.fetchStatus === "idle")
    return (
      <p className="text-xs text-muted-foreground">
        Packaging requires staff access.
      </p>
    );
  if (!access.data)
    return (
      <p role="status" className="text-xs">
        Checking Carton Studio access…
      </p>
    );
  if (!access.data.enabled)
    return (
      <p className="text-xs text-muted-foreground">
        Carton Studio is disabled for this organization.
      </p>
    );
  const user = access.data.user;
  return (
    <OrderContent
      key={user.orgId + "/" + user.id}
      user={user}
      orderId={orderId}
    />
  );
}

function OrderContent({ orderId, user }: { orderId: string; user: User }) {
  const order = useCartonOrder(user, orderId);
  const [selecting, setSelecting] = useState(false);
  const writable = user.role !== "viewer";
  if (order.error)
    return (
      <div className="flex items-center gap-3 text-xs">
        <span role="alert">{order.error.message}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void order.refetch()}
        >
          Retry
        </Button>
      </div>
    );
  if (!order.data)
    return (
      <p role="status" className="text-xs">
        Loading saved packaging…
      </p>
    );
  return (
    <div className="space-y-3 text-sm">
      {!order.data.links.length && (
        <p className="text-xs text-muted-foreground">
          No packaging revisions linked to this order.
        </p>
      )}
      {order.data.links.map((link) => (
        <div key={link.id} className="flex items-center justify-between gap-2">
          <WorkspaceLink
            to={cartonHref(orderId, link)}
            className="min-w-0 break-words text-primary hover:underline"
          >
            <span className="font-medium">{link.name}</span>
            <span className="block text-xs">
              {link.number} · Rev {link.revision} · Open and export
            </span>
          </WorkspaceLink>
          {writable && <Unlink link={link} user={user} />}
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" asChild>
          <WorkspaceLink to={cartonHref(orderId)}>
            <ArrowUpRight />
            Open Carton Studio
          </WorkspaceLink>
        </Button>
        {writable && (
          <Button
            size="sm"
            type="button"
            variant="outline"
            aria-expanded={selecting}
            onClick={() => setSelecting(!selecting)}
          >
            <Link2 />
            {selecting ? "Close picker" : "Link existing design"}
          </Button>
        )}
      </div>
      {selecting && writable && (
        <DesignPicker
          order={order.data}
          user={user}
          close={() => setSelecting(false)}
        />
      )}
    </div>
  );
}

function DesignPicker({
  order,
  user,
  close,
}: {
  order: CartonOrder;
  user: User;
  close: () => void;
}) {
  const [term, setTerm] = useState("");
  const [designId, setDesign] = useState("");
  const [revision, setRevision] = useState("");
  const search = useDebouncedValue(term.trim());
  const candidates = useQuery({
    queryKey: cartonKey(user, "order-picker", search),
    queryFn: () =>
      api<{ items: Row[]; total: number }>(
        "designs?limit=15&archived=false&q=" + encodeURIComponent(search),
      ),
    staleTime: 0,
    enabled: search === term.trim(),
  });
  const history = useQuery({
    queryKey: cartonKey(user, "history", designId),
    queryFn: () =>
      api<Row[]>("designs/" + encodeURIComponent(designId) + "/history"),
    enabled: !!designId,
    staleTime: 0,
  });
  const action = useAssociation(user);
  const selected = history.data?.find(
    (row) => row.revision === Number(revision),
  );
  const linked = order.links.some(
    (link) =>
      link.designId === designId && link.revision === selected?.revision,
  );
  const error = candidates.error || history.error || action.error;
  return (
    <fieldset
      className="grid min-w-0 gap-2 border-t pt-3 text-xs"
      disabled={action.isPending}
    >
      <Input
        aria-label="Find packaging design"
        type="search"
        placeholder="Find design by name or number"
        value={term}
        onChange={(e) => {
          setTerm(e.target.value);
          setDesign("");
          setRevision("");
          action.reset();
        }}
      />
      {candidates.data && term.trim() === search && (
        <select
          className="h-9 w-full min-w-0 rounded-md border bg-background px-2"
          aria-label="Packaging design"
          value={designId}
          onChange={(e) => {
            setDesign(e.target.value);
            setRevision("");
            action.reset();
          }}
        >
          <option value="">
            {candidates.data.total ? "Select design" : "No designs found"}
          </option>
          {candidates.data.items.map((row) => (
            <option key={row.id} value={row.id}>
              {row.number} · {row.design.name}
            </option>
          ))}
        </select>
      )}
      {(candidates.data?.total ?? 0) > 15 && (
        <span className="text-muted-foreground">
          Showing 15 matches. Refine your search for more.
        </span>
      )}
      {designId && history.data && (
        <select
          className="h-9 w-full min-w-0 rounded-md border bg-background px-2"
          aria-label="Packaging revision"
          value={revision}
          onChange={(e) => {
            setRevision(e.target.value);
            action.reset();
          }}
        >
          <option value="">Select saved revision</option>
          {history.data.map((row) => (
            <option key={row.revision} value={row.revision}>
              Rev {row.revision} · {row.design.name} ·{" "}
              {row.design.approved
                ? "Approved"
                : row.design.tested
                  ? "Tested"
                  : row.design.stage}
            </option>
          ))}
        </select>
      )}
      {selected && (
        <div>
          <p>
            {selected.design.length} × {selected.design.width} ×{" "}
            {selected.design.height} in · {selected.design.material.name}
          </p>
          <Button
            type="button"
            size="sm"
            className="mt-2"
            disabled={linked}
            onClick={() =>
              action.mutate(
                { designId, revision: selected.revision, orderId: order.id },
                { onSuccess: close },
              )
            }
          >
            {linked ? "Already linked" : "Link revision " + selected.revision}
          </Button>
        </div>
      )}
      {(candidates.isLoading || history.isLoading) && (
        <span role="status">Loading designs…</span>
      )}
      {error && (
        <span role="alert" className="text-destructive">
          {error.message}
        </span>
      )}
    </fieldset>
  );
}
