import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Link, Outlet, Route, Routes } from "react-router-dom";
import { ThemeProvider } from "@/hooks/useTheme";
import { queryClient } from "@/lib/queryClient";
import { NavigationGuardProvider } from "@/contexts/NavigationGuardContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkspaceTabBar, WorkspacePanels, WorkspaceTabsProvider } from "@/features/workspaces/WorkspaceTabs";
import { AssistantDock, AssistantWorkspaceProvider } from "@/features/assistant";
import FulfillmentShipmentDetailPage from "@/pages/fulfillment-shipment-detail";
import "@/index.css";

const alternateId = new URLSearchParams(location.search).get("alternate");

function StaffWorkspace() {
  return <AssistantWorkspaceProvider><WorkspaceTabsProvider scope={{ userId: "synthetic", organizationId: "synthetic" }}>
    <WorkspaceTabBar />
    <div className="flex h-[calc(100vh-36px)]">
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Link className="p-2 underline" to={"/fulfillment/shipments/" + alternateId}>Alternate shipment</Link>
        <WorkspacePanels><Outlet /></WorkspacePanels>
      </main>
      <AssistantDock side="right" />
    </div>
  </WorkspaceTabsProvider></AssistantWorkspaceProvider>;
}

createRoot(document.getElementById("root")!).render(<ThemeProvider><QueryClientProvider client={queryClient}>
  <BrowserRouter><NavigationGuardProvider><TooltipProvider>
    <Routes><Route element={<StaffWorkspace />}>
      <Route path="/fulfillment/shipments/:shipmentId" element={<FulfillmentShipmentDetailPage />} />
    </Route></Routes>
  </TooltipProvider></NavigationGuardProvider></BrowserRouter>
</QueryClientProvider></ThemeProvider>);
