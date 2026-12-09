import type { QueryClient } from '@tanstack/react-query';
import { clearNotificationSession } from '@/hooks/use-toast';

// A route transition alone would retain mounted assistant/editor state.
export async function finishOrgSelection(client: QueryClient) {
  clearNotificationSession();
  try { await client.cancelQueries(); } finally {
    client.clear();
    try { localStorage.setItem('ph.browser-scope-version', crypto.randomUUID()); } catch { /* storage optional */ }
    window.location.replace('/dashboard');
  }
}
