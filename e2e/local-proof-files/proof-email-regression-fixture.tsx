import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@/hooks/useTheme';
import { NavigationGuardProvider } from '@/contexts/NavigationGuardContext';
import { SingleEditorWorkspace } from '@/contexts/WorkspaceContext';
import { queryClient } from '@/lib/queryClient';
import { TooltipProvider } from '@/components/ui/tooltip';
import { NotificationArea } from '@/components/layout/NotificationArea';
import StaffProofingPage from '@/pages/StaffProofingPage';
import PortalProofPage from '@/pages/portal/portal-proof';
import '../../client/src/index.css';

window.addEventListener('proof-fixture-refresh', () => {
  void queryClient.invalidateQueries({ queryKey: ['/api/proofing/versions/file'] });
});

const OrderDetail = React.lazy(() => import('@/pages/order-detail'));

createRoot(document.getElementById('root')!).render(
  <ThemeProvider><QueryClientProvider client={queryClient}><TooltipProvider><BrowserRouter><NavigationGuardProvider>
    <Routes>
      <Route path="/orders/:id" element={<SingleEditorWorkspace>
        <React.Suspense fallback={<p role="status">Loading Order Details…</p>}><OrderDetail /></React.Suspense>
      </SingleEditorWorkspace>} />
      <Route path="/production/proofing" element={<StaffProofingPage />} />
      <Route path="/portal/proof/:token" element={<PortalProofPage />} />
    </Routes>
    <NotificationArea />
  </NavigationGuardProvider></BrowserRouter></TooltipProvider></QueryClientProvider></ThemeProvider>,
);
