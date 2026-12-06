import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '@/lib/queryClient';
import { AssistantWorkspaceProvider } from '@/features/assistant/AssistantWorkspaceProvider';
import { AssistantLauncher, AssistantOverlay } from '@/features/assistant/AssistantWorkspace';
import '@/index.css';

createRoot(document.getElementById('root')!).render(
  <BrowserRouter><QueryClientProvider client={queryClient}><AssistantWorkspaceProvider>
    <AssistantLauncher /><AssistantOverlay />
  </AssistantWorkspaceProvider></QueryClientProvider></BrowserRouter>,
);
