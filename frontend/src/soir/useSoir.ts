import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { errorMessage, toast } from '../lib/feedback';
import type { AutoItem, AutoQueue, AutoSettings, SoirCard } from './vintedAuto';

const QUEUE = ['vinted-auto', 'queue'];
const CARDS = ['vinted-auto', 'cards'];
const MUTATION = ['vinted-auto'];

export const useQueue = () => useQuery<AutoQueue>({ queryKey: QUEUE, queryFn: () => apiFetch<AutoQueue>('/vinted-auto'), refetchInterval: 60000 });
export const useSoirCards = () => useQuery<SoirCard[]>({ queryKey: CARDS, queryFn: () => apiFetch<SoirCard[]>('/vinted-auto/cards'), staleTime: 5 * 60000 });

/** Applique le changement à l'écran tout de suite, puis se cale sur le serveur une fois tous les taps partis. */
function useQueueMutation<V, R>(run: (vars: V) => Promise<R>, preview: (queue: AutoQueue, vars: V) => AutoQueue, failure: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: MUTATION,
    mutationFn: run,
    onMutate: async (vars: V) => {
      await qc.cancelQueries({ queryKey: QUEUE });
      qc.setQueryData<AutoQueue>(QUEUE, (old) => old && preview(old, vars));
    },
    onError: (e) => toast.error(failure, { description: errorMessage(e) }),
    onSettled: () => { if (qc.isMutating({ mutationKey: MUTATION }) === 1) return qc.invalidateQueries({ queryKey: QUEUE }); },
  });
}

const placeholder = (card_id: string): AutoItem => ({
  id: `tmp-${card_id}`, card_id, status: 'queued', position: Number.MAX_SAFE_INTEGER,
  vinted_url: null, error: null, claimed_at: null, finished_at: null, created_at: '',
});

export const useAdd = () => useQueueMutation(
  (card_ids: string[]) => apiFetch<{ added: number; skipped: number }>('/vinted-auto/items', { method: 'POST', body: JSON.stringify({ card_ids }) }),
  (q, ids) => ({ ...q, items: [...q.items, ...ids.map(placeholder)] }),
  'Carte non ajoutée',
);
export const useRemove = () => useQueueMutation(
  (id: string) => apiFetch<void>(`/vinted-auto/items/${id}`, { method: 'DELETE' }),
  (q, id) => ({ ...q, items: q.items.filter((i) => i.id !== id) }),
  'Carte non retirée',
);
export const useRemoveCards = () => useQueueMutation(
  (card_ids: string[]) => apiFetch<void>('/vinted-auto/items/remove', { method: 'POST', body: JSON.stringify({ card_ids }) }),
  (q, ids) => ({ ...q, items: q.items.filter((i) => i.status !== 'queued' || !ids.includes(i.card_id)) }),
  'Équipe non retirée',
);
export const useClear = () => useQueueMutation<void, void>(
  () => apiFetch<void>('/vinted-auto/items', { method: 'DELETE' }),
  (q) => ({ ...q, items: q.items.filter((i) => i.status !== 'queued') }),
  'File non vidée',
);
export const useMove = () => useQueueMutation(
  ({ id, action }: { id: string; action: 'first' | 'retry' }) => apiFetch<{ ok: boolean }>(`/vinted-auto/items/${id}`, { method: 'PATCH', body: JSON.stringify({ action }) }),
  (q, { id, action }) => {
    const item = q.items.find((i) => i.id === id);
    if (!item) return q;
    const rest = q.items.filter((i) => i.id !== id);
    const queued = { ...item, status: 'queued' as const, error: null, claimed_at: null };
    return { ...q, items: action === 'first' ? [queued, ...rest] : [...rest, queued] };
  },
  'Ordre non changé',
);
export const useSwitch = () => useQueueMutation(
  (enabled: boolean) => apiFetch<AutoSettings>('/vinted-auto/settings', { method: 'PUT', body: JSON.stringify({ enabled }) }),
  (q, enabled) => ({ ...q, settings: { ...q.settings, enabled, paused_reason: null } }),
  'Réglage non enregistré',
);

/** Prix, ou lien d'une annonce déjà en ligne, enregistré sur la carte CardVaults. */
export function useSaveCard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...changes }: { id: string; price?: number; vinted_price?: number; vinted_url?: string }) =>
      apiFetch<unknown>(`/cards/${id}`, { method: 'PATCH', body: JSON.stringify(changes) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: CARDS }),
    onError: (e) => toast.error('Carte non enregistrée', { description: errorMessage(e) }),
  });
}
