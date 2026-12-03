import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { CompanyInfoInvoiceBrandingCard } from '@/components/settings/CompanyInfoInvoiceBrandingCard';
import { BrowserRouter, useLocation } from 'react-router-dom';
import { NavigationGuardProvider } from '@/contexts/NavigationGuardContext';
import { useOptionalNavigationGuard } from '@/contexts/navigationGuardRegistration';

function Fixture() {
  const location = useLocation();
  const guard = useOptionalNavigationGuard();
  if (location.pathname === '/other') return <div>Other page</div>;
  return <><button onClick={() => guard?.guardedNavigate('/other')}>Leave Company Info</button><CompanyInfoInvoiceBrandingCard /></>;
}

createRoot(document.getElementById('root')!).render(
  <BrowserRouter><NavigationGuardProvider><QueryClientProvider client={queryClient}><Fixture /></QueryClientProvider></NavigationGuardProvider></BrowserRouter>,
);
