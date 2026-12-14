import { useQuery } from '@tanstack/react-query';
import { normalizeOrderIdentifierPolicy } from '@shared/orderIntakePolicy';
import { apiFetch } from '@/lib/queryClient';
import { useActiveOrganizationRole } from './useActiveOrganizationRole';

export const orderIntakePolicyKey = '/api/orders/intake-policy';

export function useOrderIdentifierPolicy(enabled = true) {
  const { activeOrgId } = useActiveOrganizationRole({ enabled });
  const { data } = useQuery({
    queryKey: [orderIntakePolicyKey, activeOrgId],
    enabled: enabled && Boolean(activeOrgId),
    queryFn: async () => {
      const response = await apiFetch(orderIntakePolicyKey);
      if (!response.ok) throw new Error('Could not load order intake policy.');
      return normalizeOrderIdentifierPolicy((await response.json()).identifierPolicy);
    },
  });
  return normalizeOrderIdentifierPolicy(data);
}