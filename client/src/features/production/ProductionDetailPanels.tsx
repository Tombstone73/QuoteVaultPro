import { Children, useEffect, useRef, useState, type ReactNode } from "react";
import { PanelGroup, type ImperativePanelGroupHandle } from "react-resizable-panels";
import { Button } from "@/components/ui/button";
import { ResizableHandle, ResizablePanel } from "@/components/ui/resizable";
import { useAuth } from "@/hooks/useAuth";
import type { ProductionStationPage } from "@/lib/productionBoard";

const DEFAULT_WIDTHS = [48, 25, 27];
const MIN_WIDTHS = [30, 22, 24];
const PANEL_NAMES = ["Artwork and production files", "Production notes and machine", "Job details"];

export function ProductionDetailPanels({ station, children }: { station: ProductionStationPage; children: ReactNode }) {
  const { user } = useAuth();
  const element = useRef<HTMLDivElement>(null);
  const group = useRef<ImperativePanelGroupHandle>(null);
  const [wide, setWide] = useState(false);
  const layoutKey = `production-detail.${station}.${user?.id ?? "device"}`;
  const panels = Children.toArray(children);

  useEffect(() => {
    if (!element.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 880));
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={element} className="min-w-0">
      {wide ? (
        <>
          <div className="mb-2 flex justify-end">
            <Button type="button" size="sm" variant="outline" onClick={() => group.current?.setLayout(DEFAULT_WIDTHS)}>
              Reset panel widths
            </Button>
          </div>
          <PanelGroup key={layoutKey} ref={group} direction="horizontal" autoSaveId={layoutKey} className="w-full items-stretch">
            {panels.map((panel, index) => (
              <ProductionDetailPanel key={PANEL_NAMES[index]} groupId={layoutKey} index={index}>{panel}</ProductionDetailPanel>
            ))}
          </PanelGroup>
        </>
      ) : <div className="grid min-w-0 gap-4">{panels}</div>}
    </div>
  );
}

function ProductionDetailPanel({ groupId, index, children }: { groupId: string; index: number; children: ReactNode }) {
  return (
    <>
      {index > 0 && <ResizableHandle withHandle aria-label={`Resize ${PANEL_NAMES[index]}`} className="mx-2 touch-none" />}
      <ResizablePanel id={`${groupId}-${index}`} order={index} defaultSize={DEFAULT_WIDTHS[index]} minSize={MIN_WIDTHS[index]} className="min-w-0 break-words">
        {children}
      </ResizablePanel>
    </>
  );
}
