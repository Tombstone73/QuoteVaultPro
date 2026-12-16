import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/hooks/useTheme";
import { queryClient } from "@/lib/queryClient";
import { TooltipProvider } from "@/components/ui/tooltip";
import { NotificationArea } from "@/components/layout/NotificationArea";
import { NavigationGuardProvider } from "@/contexts/NavigationGuardContext";
import { PortalLayout } from "@/components/portal/PortalLayout";
import ProofDetail from "@/pages/portal/proof-detail";
import Proofs from "@/pages/portal/proofs";
import ProofToken from "@/pages/portal/portal-proof";
import "../../client/src/index.css";

async function mount() {
  // An optional local-only checkout of the baseline route supplies the before screenshot.
  const baselinePath = "/e2e/local-proof-files/.before-proof-review.tsx";
  const Detail = new URLSearchParams(window.location.search).has("before")
    ? (await import(/* @vite-ignore */ baselinePath)).default : ProofDetail;
  createRoot(document.getElementById("root")!).render(
    <ThemeProvider><QueryClientProvider client={queryClient}><TooltipProvider><BrowserRouter><NavigationGuardProvider>
      <Routes>
        <Route path="/portal" element={<PortalLayout />}>
          <Route path="proofs" element={<Proofs />} />
          <Route path="proofs/:id" element={<Detail />} />
        </Route>
        <Route path="/portal/proof/:token" element={<ProofToken />} />
      </Routes>
      <NotificationArea />
    </NavigationGuardProvider></BrowserRouter></TooltipProvider></QueryClientProvider></ThemeProvider>,
  );
}
void mount();
