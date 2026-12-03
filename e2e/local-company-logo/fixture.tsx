import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { CompanyInfoInvoiceBrandingCard } from '@/components/settings/CompanyInfoInvoiceBrandingCard';

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}><CompanyInfoInvoiceBrandingCard /></QueryClientProvider>,
);
