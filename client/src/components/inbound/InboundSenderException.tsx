import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { SenderConflict } from '@shared/inboundEmailImport';
import { apiFetch } from '@/lib/queryClient';
import { Button } from '@/components/ui/button';

export function InboundSenderException({ pair, canManage, onChanged, disabled }: {
  pair: SenderConflict; canManage?: boolean; onChanged?: () => void; disabled?: boolean;
}) {
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: async () => {
      const response = await apiFetch('/api/inbound-orders/email/sender-exception', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pair, allowed: !pair.allowed }),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.message ?? 'Could not update sender policy.');
    },
    onSuccess: () => {
      for (const key of ['trust-rules', 'pull-diagnostics']) {
        void client.invalidateQueries({ queryKey: ['/api/inbound-orders/email/' + key] });
      }
      onChanged?.();
    },
  });
  const action = pair.allowed ? 'Remove sender exception' : 'Always allow this sender';
  return <div className="space-y-1 rounded-md border p-2 text-sm">
    <p>{pair.allowed ? 'Sender exception' : 'Trust conflict'} · {pair.sender} is trusted, but {pair.domain} is ignored.</p>
    <p>{pair.allowed ? 'This address bypasses that domain ignore.' : 'The domain ignore takes priority.'} Other rules and attachment checks still apply.</p>
    <p>Changing future mail policy does not import skipped messages.</p>
    {canManage && <Button type="button" variant="outline" size="sm" disabled={disabled || change.isPending}
      onClick={() => {
        if (window.confirm(`${action} for ${pair.sender}?\nOnly the ${pair.domain} domain ignore is affected. This changes future mail and leaves skipped messages untouched.`)) change.mutate();
      }}>{action}</Button>}
    {change.error && <p role="alert">{change.error.message}</p>}
  </div>;
}
