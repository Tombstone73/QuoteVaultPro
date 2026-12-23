import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { NavigationGuardProvider } from "@/contexts/NavigationGuardContext";
import { QuoteEditorPage } from "@/features/quotes/editor/QuoteEditorPage";
import { queryClient } from "@/lib/queryClient";
import InternalQuotes from "@/pages/internal-quotes";
import "@/index.css";

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <BrowserRouter>
      <NavigationGuardProvider>
        <TooltipProvider>
          <Routes>
            <Route path="/quotes" element={<InternalQuotes />} />
            <Route path="/quotes/:quoteId" element={<QuoteEditorPage mode="view" />} />
            <Route path="/orders/:id" element={<Link to="/quotes">Quotes</Link>} />
          </Routes>
        </TooltipProvider>
      </NavigationGuardProvider>
    </BrowserRouter>
  </QueryClientProvider>,
);
