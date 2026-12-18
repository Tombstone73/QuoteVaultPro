import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDebouncedValue } from "@/hooks/useCustomerSearch";
import type {
  Material,
  Design,
  Saved,
  Unit,
  User,
} from "@shared/cartonStudio/shared";
import { api, useCartonAccess } from "./api";
import {
  cartonKey,
  type PackagingLink,
  useAssociation,
  useCartonOrder,
} from "./orderData";
import { LineSuggestion } from "./LineSuggestion";
import { Unlink } from "./Unlink";

type Props = {
  orderId?: string | null;
  design: Design;
  materials: Material[];
  saved: Saved | null;
  unit: Unit;
  dirty: boolean;
  readOnly: boolean;
  canLink: boolean;
  onChange: (d: Design) => void;
};

export default function OrderLinks(props: Props) {
  const [expanded, setExpanded] = useState(!!props.orderId);
  return (
    <details
      open={expanded}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary>
        <Link2 size={16} />
        Orders &amp; customers
        <ChevronDown size={16} />
      </summary>
      {expanded && <Access {...props} />}
    </details>
  );
}

function Access(props: Props) {
  const access = useCartonAccess();
  if (access.error) return <p role="alert">{access.error.message}</p>;
  const user = access.data?.user;
  if (!access.data?.enabled || !user) return null;
  return (
    <Connections
      key={[user.orgId, user.id, props.orderId].join("/")}
      {...props}
      user={user}
    />
  );
}

type Target = { id: string; label: string };
function Connections({
  orderId,
  saved,
  unit,
  design,
  materials,
  dirty,
  canLink,
  readOnly,
  user,
  onChange,
}: Props & { user: User }) {
  const [kind, setKind] = useState<"order" | "customer">("order");
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState<Target>();
  const q = useDebouncedValue(search.trim());
  const action = useAssociation(user);
  const editable = canLink && user.role !== "viewer";
  const targets = useQuery({
    queryKey: cartonKey(user, "targets", kind, q),
    queryFn: () => api<Target[]>("targets?" + new URLSearchParams({ kind, q })),
    enabled: editable && !!q && q === search.trim() && !target,
    staleTime: 30000,
  });
  const links = useQuery({
    queryKey: cartonKey(user, "links", saved?.id || ""),
    queryFn: () =>
      api<PackagingLink[]>("links?designId=" + encodeURIComponent(saved!.id)),
    enabled: !!saved,
    staleTime: 0,
  });
  const selectedOrder = target
    ? kind === "order"
      ? target.id
      : null
    : orderId;
  const order = useCartonOrder(user, selectedOrder);
  const choose = (value?: Target) => {
    setTarget(value);
    setSearch("");
    action.reset();
  };
  const destination =
    selectedOrder && order.data
      ? { orderId: order.data.id }
      : kind === "customer" && target
        ? { customerId: target.id }
        : undefined;
  const linked = links.data?.some(
    (link) =>
      link.revision === saved?.revision &&
      (selectedOrder
        ? link.orderId === selectedOrder
        : !link.orderId && link.customerId === target?.id),
  );
  return (
    <div className="cad-group">
      {order.isLoading && <p role="status">Loading saved order…</p>}
      {order.error && <p role="alert">{order.error.message}</p>}
      {order.data && (
        <>
          <strong className="text-xs">
            Order {order.data.number} · {order.data.customer}
          </strong>
          {!readOnly && (
            <LineSuggestion
              key={order.data.id + unit}
              order={order.data}
              materials={materials}
              design={design}
              unit={unit}
              onChange={onChange}
            />
          )}
        </>
      )}
      {target && (
        <div className="flex items-center justify-between gap-2">
          {kind === "customer" && <strong>{target.label}</strong>}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => choose()}
          >
            Clear selection
          </Button>
        </div>
      )}
      {editable && (
        <>
          {!!saved && !dirty && destination && !links.error && (
            <Button
              type="button"
              size="sm"
              disabled={action.isPending || !links.data || linked}
              onClick={() =>
                action.mutate({
                  designId: saved.id,
                  revision: saved.revision,
                  ...destination,
                })
              }
            >
              {linked
                ? "Revision linked"
                : "Link revision " +
                  saved.revision +
                  " to " +
                  ("orderId" in destination ? "order" : "customer")}
            </Button>
          )}
          {(!saved || dirty) && (
            <p>Save the design first, then link its revision.</p>
          )}
          {action.error && <p role="alert">{action.error.message}</p>}
          {!target && (
            <div className="grid gap-2">
              <div className="cad-row">
                <label>
                  Find
                  <select
                    value={kind}
                    onChange={(e) => {
                      setKind(e.target.value as "order" | "customer");
                      choose();
                    }}
                  >
                    <option value="order">Order</option>
                    <option value="customer">Customer</option>
                  </select>
                </label>
                <label>
                  Search {kind}
                  <input
                    type="search"
                    placeholder={kind === "order" ? "Number" : "Name"}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </label>
              </div>
              {q && q === search.trim() && (
                <div className="max-h-40 overflow-auto">
                  {targets.isLoading && <p role="status">Searching…</p>}
                  {targets.error && <p role="alert">{targets.error.message}</p>}
                  {targets.data?.length === 0 && <p>No matches</p>}
                  {targets.data?.map((row) => (
                    <button
                      className="block w-full border-b py-2 text-left text-xs hover:bg-muted"
                      key={row.id}
                      type="button"
                      onClick={() => choose(row)}
                    >
                      {row.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
      {links.error && <p role="alert">{links.error.message}</p>}
      {links.data && (
        <div className="space-y-2 text-xs">
          <strong>Saved links · all revisions</strong>
          {!links.data.length && <p>No links yet.</p>}
          {links.data.map((link) => (
            <div
              key={link.id}
              className="flex items-center justify-between gap-2"
            >
              <span>
                {link.orderId ? "Order " + link.orderNumber + " · " : ""}
                {link.customer} · Rev {link.revision}
              </span>
              {editable && <Unlink user={user} link={link} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
