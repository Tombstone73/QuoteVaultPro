import type { ProductionTicketSnapshot } from "@shared/productionTicketDirectPrint";
import { ticketRowStyle } from "@/lib/ticketRender";
import { ticketReasonBanner } from "@/lib/ticketPrintOverrides";
import { ThermalDivider, ThermalLabel, ThermalPrintPage, ThermalQrBlock, ThermalSection } from "./ticketPrintPrimitives";

type ArtworkSet = ProductionTicketSnapshot["artworkSets"][number];
type TicketArtworkSet = Omit<ArtworkSet, "artwork"> & {
  artwork: (ArtworkSet["artwork"][number] & { thumbnailUnavailable?: boolean })[];
};

function artworkQuantityLabel(value: unknown) {
  const quantity = Number(value);
  return value != null && Number.isInteger(quantity) && quantity > 0 ? `QTY ${quantity}` : "Allocation not specified";
}


export function ProductionTicketPrintContent({
  reason, rows, artworkSets, reprintCount, qrDataUrl, printedAt,
}: Omit<ProductionTicketSnapshot, "artworkSets"> & {
  artworkSets: TicketArtworkSet[];
  qrDataUrl: string | null;
  printedAt: Date;
}) {
  const reasonBanner = ticketReasonBanner(reason);
  return (
    <ThermalPrintPage>
      {reasonBanner && (
        <div
          style={{
            border: "2px solid #000",
            textAlign: "center",
            fontWeight: 900,
            fontSize: "18px",
            lineHeight: 1.05,
            padding: "1.5mm",
            marginBottom: "1mm",
          }}
        >
          {reasonBanner}
        </div>
      )}
      {rows.map((row) => (
        <div key={row.key}>
          {row.format.dividerBefore && <ThermalDivider />}
          <ThermalSection compact>
            {row.key !== "rush" && (
              <ThermalLabel align={row.format.align}>{row.label}</ThermalLabel>
            )}
            <div style={ticketRowStyle(row.format)}>
              {row.key === "rush" ? `★ ${row.value} ★` : row.value}
            </div>
          </ThermalSection>
          {row.format.dividerAfter && <ThermalDivider />}
        </div>
      ))}

      {artworkSets.length > 0 && <><ThermalDivider />
      <ThermalSection compact>
        <ThermalLabel>Artwork</ThermalLabel>
        {artworkSets.map((set, setIndex) => (
            <div key={set.id} style={{ marginTop: "1.5mm" }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "2mm", fontSize: "13px", fontWeight: 900, lineHeight: 1.1 }}>
                <span>Artwork Set {setIndex + 1}{set.artwork.length > 1 ? ` · ${set.artwork.length} required layers` : ""}</span>
                <span>{artworkQuantityLabel(set.quantity)}</span>
              </div>
              {set.artwork.map((art) => (
                <div key={art.id} style={{ marginTop: "1mm" }}>
                  <div style={{ fontSize: "11px", fontWeight: 700, lineHeight: 1.1 }}>{art.fileName}</div>
                  {art.side ? (
                    <div style={{ fontSize: "10px", fontWeight: 700, lineHeight: 1.1 }}>
                      {String(art.side).toUpperCase()}
                    </div>
                  ) : null}
                  {art.thumbnail ? (
                    <img
                      src={art.thumbnail}
                      alt="Artwork preview"
                      style={{
                        width: "100%",
                        maxHeight: "40mm",
                        objectFit: "contain",
                        filter: "grayscale(1) contrast(1.15)",
                        border: "1.5px solid #000",
                        marginTop: "1mm",
                      }}
                    />
                  ) : null}
                  {art.thumbnailUnavailable ? <div style={{ fontSize: "11px" }}>Thumbnail unavailable</div> : null}
                </div>
              ))}
            </div>
          ))}
      </ThermalSection></>}

      {/* QR CODE — links back to the job in TitanOS */}
      <ThermalDivider />
      <ThermalQrBlock
        qrDataUrl={qrDataUrl}
        alt="Job QR code"
        instruction="Scan to open job in Printers Hero"
        timestamp={`Printed ${printedAt.toLocaleString()}`}
      >
        {reprintCount > 0 && (
          <div style={{ fontSize: "13px", fontWeight: 900, lineHeight: 1.1, marginTop: "1.5mm" }}>
            Reprints: {reprintCount}
          </div>
        )}
      </ThermalQrBlock>
    </ThermalPrintPage>
  );
}
