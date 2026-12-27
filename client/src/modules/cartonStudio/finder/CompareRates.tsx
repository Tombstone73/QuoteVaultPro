import { packingNames } from "@shared/cartonStudio/packing";
import { useState } from "react";
import type { Option } from "@shared/cartonStudio/finder/search";
import { api } from "../api";
import { messageOf } from "../controls";
type Reply = {
  mode: "test" | "live";
  quotes: { serviceCode: string; serviceName: string; total: string }[][];
};
export function CompareRates({ options }: { options: Option[] }) {
  const [shipmentId, setId] = useState(""),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [reply, setReply] = useState<Reply>();
  const choices = options.filter(
    (o) => o.shipping.billable != null && o.cartons <= 20,
  );
  if (!options.length || options[0].shipping.mode !== "UPS") return null;
  async function compare() {
    if (!choices.length || !shipmentId.trim() || pending) return;
    setPending(true);
    setReply(undefined);
    setError("");
    try {
      setReply(
        await api<Reply>("compare-ups", "POST", {
          shipmentId: shipmentId.trim(),
          options: choices.map((o) => ({
            outside: o.shipping.outside,
            full: o.heaviest,
            last: o.lastWeight,
            cartons: o.cartons,
          })),
        }),
      );
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <details className="fit-rates">
      <summary>
        Compare negotiated UPS rates · {choices.length} eligible
      </summary>
      <div>
        <p>
          Uses the ship date, origin and destination of an existing company-paid
          US UPS draft. Only primary options with known weights and up to 20
          eligible cartons can be rated. No label, saved quote or shipment
          changes.
        </p>
        {!!choices.length && (
          <>
            <label>
              Draft shipment ID
              <input
                disabled={pending}
                value={shipmentId}
                onChange={(e) => {
                  setId(e.target.value);
                  setReply(undefined);
                  setError("");
                }}
              />
            </label>
            <p>
              This sends the draft addresses and estimated packages to the
              connected UPS account. Confirm the destination before requesting.
            </p>
            <button
              className="ui-btn"
              disabled={!shipmentId.trim() || pending}
              onClick={compare}
            >
              {pending ? "Requesting…" : "Request UPS estimates"}
            </button>
            {error && <p role="alert">{error}</p>}
            {reply && (
              <>
                <b>
                  {reply.mode === "test"
                    ? "UPS test environment · sample rates only"
                    : "Negotiated UPS estimates · USD"}
                </b>
                {reply.quotes.map((rates, j) => (
                  <div key={j}>
                    <b>
                      {
                        packingNames[
                          choices[j].design.packing?.configuration?.mode ??
                            "flat"
                        ]
                      }{" "}
                      · {choices[j].design.style} · {choices[j].cartons} cartons
                    </b>
                    {!rates.length && (
                      <p>
                        No negotiated rate returned. Verify the connection,
                        draft and service.
                      </p>
                    )}
                    {rates.map((r, index) => (
                      <p key={index}>
                        {r.serviceName} · ${r.total} shipping{" "}
                        {choices[j].cost.total != null
                          ? " · $" +
                            (Number(r.total) + choices[j].cost.total!).toFixed(
                              2,
                            ) +
                            " with packaging"
                          : " · packaging incomplete"}
                      </p>
                    ))}
                  </div>
                ))}
              </>
            )}
          </>
        )}
      </div>
    </details>
  );
}
