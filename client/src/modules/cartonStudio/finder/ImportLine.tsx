import { useState } from "react";
import type { User } from "@shared/cartonStudio/shared";
import { Modal, Failure, messageOf } from "../controls";
import { api } from "../api";
import { useCartonOrder, type CartonOrder } from "../orderData";
export type Line = CartonOrder["lines"][number];
type Target = { id: string; label: string };
export function ImportLine({
  user,
  orderId,
  close,
  apply,
}: {
  user: User;
  orderId: string | null;
  close: () => void;
  apply: (line: Line) => void;
}) {
  const [term, setTerm] = useState(""),
    [matches, setMatches] = useState<Target[]>(),
    [id, setId] = useState(orderId);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const order = useCartonOrder(user, id);
  return (
    <Modal title="Import order line" close={close}>
      <form
        className="bf-import"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!term.trim() || busy) return;
          setBusy(true);
          setError("");
          setId(null);
          setMatches(undefined);
          try {
            setMatches(
              await api<Target[]>(
                "targets?" +
                  new URLSearchParams({ kind: "order", q: term.trim() }),
              ),
            );
          } catch (err) {
            setError(messageOf(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          Order number or customer
          <input
            value={term}
            maxLength={300}
            onChange={(e) => setTerm(e.target.value)}
          />
        </label>
        <button disabled={busy || !term.trim()} className="ui-btn">
          Search orders
        </button>
      </form>
      {error && <Failure message={error} />}
      {!id && matches?.length === 0 && <p>No orders found.</p>}
      {!id &&
        matches?.map((t) => (
          <button
            key={t.id}
            className="ui-btn bf-line"
            onClick={() => setId(t.id)}
          >
            {t.label}
          </button>
        ))}
      {order.error && <Failure message={messageOf(order.error)} />}
      {id && order.isLoading && <p>Loading lines…</p>}
      {order.data && (
        <>
          <h2>
            #{order.data.number} · {order.data.customer}
          </h2>
          <p>
            Apply finished size and quantity. A uniquely linked board can be
            selected separately. Thickness and packing inputs reset. No order
            link is created.
          </p>
          {!order.data.lines.length && <p>No lines available.</p>}
          {order.data.lines.map((l) => (
            <button
              key={l.id}
              className="ui-btn bf-line"
              onClick={() => apply(l)}
            >
              {l.description} · {l.quantity} pcs ·{" "}
              {l.width && l.height
                ? l.width + " × " + l.height + " in"
                : "No size"}{" "}
              {l.materialName && " · " + l.materialName}
            </button>
          ))}
        </>
      )}
    </Modal>
  );
}
