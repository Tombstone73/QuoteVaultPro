import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { NavigationGuardProvider } from '@/contexts/NavigationGuardContext';
import { ThemeProvider } from '@/hooks/useTheme';
import { queryClient } from '@/lib/queryClient';
import SettingsIntegrations from '@/pages/settings/integrations';
import CustomerDetailPage from '@/pages/customer-detail-enhanced';
import InvoiceDetailPage from '@/pages/invoice-detail';
import '@/index.css';

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <BrowserRouter>
        <ThemeProvider>
          <NavigationGuardProvider>
            <Routes>
              <Route path="/customers/:id" element={<><Link to="/settings/integrations">Open import settings</Link><CustomerDetailPage /></>} />
              <Route path="/invoices/:id" element={<InvoiceDetailPage />} />
              <Route path="/settings/integrations" element={<SettingsIntegrations />} />
            </Routes>
          </NavigationGuardProvider>
        </ThemeProvider>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>,
);
