import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { errorMessage, toast } from '../lib/feedback';
import type { AutoQueue, AutoSettings } from '../lib/vintedAuto';

const KEY = ['vinted-auto'];

export function useVintedAuto(enabled = true) {
  return useQuery<AutoQueue>({ queryKey: KEY, queryFn: () => apiFetch<AutoQueue>('/vinted-auto'), refetchInterval: 60000, enabled });
}

function useAutoMutation<V, R>(mutationFn: (vars: V) => Promise<R>, failure: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () => qc.invalidateQueries({ queryKey: KEY }),
    onError: (e) => toast.error(failure, { description: errorMessage(e) }),
  });
}

export const useQueueCards = () => useAutoMutation(
  (card_ids: string[]) => apiFetch<{ added: number; skipped: number }>('/vinted-auto/items', { method: 'POST', body: JSON.stringify({ card_ids }) }),
  'Ajout impossible',
);
export const useRemoveQueued = () => useAutoMutation((id: string) => apiFetch<void>(`/vinted-auto/items/${id}`, { method: 'DELETE' }), 'Retrait impossible');
export const useMoveQueued = () => useAutoMutation(
  ({ id, action }: { id: string; action: 'first' | 'retry' }) => apiFetch<{ ok: boolean }>(`/vinted-auto/items/${id}`, { method: 'PATCH', body: JSON.stringify({ action }) }),
  'Modification impossible',
);
export const useAutoSettings = () => useAutoMutation(
  (changes: Partial<Pick<AutoSettings, 'enabled' | 'daily_max'>>) => apiFetch<AutoSettings>('/vinted-auto/settings', { method: 'PUT', body: JSON.stringify(changes) }),
  'Réglage non enregistré',
);
