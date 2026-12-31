import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { Modal } from '../components/ui';
import { errorMessage, toast } from '../lib/feedback';
import type { AutoSettings } from './vintedAuto';

/** Rythme de publication, pour les comptes autorisés à dépasser 10 par jour. */
export function Pace({ settings }: { settings: AutoSettings }) {
  const [open, setOpen] = useState(false);
  if (!(settings.daily_limit > 10)) return null;
  return (
    <>
      <button className="soir-col mb-2 text-[14px] text-[var(--text-secondary)] underline" onClick={() => setOpen(true)}>
        {settings.daily_max} par jour à partir de {settings.start_hour} h
      </button>
      {open && <Editor settings={settings} onClose={() => setOpen(false)} />}
    </>
  );
}

function Editor({ settings, onClose }: { settings: AutoSettings; onClose: () => void }) {
  const qc = useQueryClient();
  const [max, setMax] = useState(settings.daily_max);
  const [hour, setHour] = useState(settings.start_hour);
  const save = useMutation({
    mutationFn: () => apiFetch<AutoSettings>('/vinted-auto/settings', { method: 'PUT', body: JSON.stringify({ daily_max: max, start_hour: hour }) }),
    onSuccess: () => { onClose(); return qc.invalidateQueries({ queryKey: ['vinted-auto'] }); },
    onError: (e) => toast.error('Réglage non enregistré', { description: errorMessage(e) }),
  });
  // Une annonce toutes les 3 minutes au plus, jusqu'à 23 h.
  const room = Math.min(settings.daily_limit, (23 - hour) * 20);
  return (
    <Modal onClose={onClose} title="Rythme" subtitle="Une annonce toutes les 3 minutes, jusqu’à 23 h."
      footer={<button className="soir-big w-full" data-main="true" disabled={save.isPending || max < 1 || max > room} onClick={() => save.mutate()}>Enregistrer</button>}>
      <div className="space-y-4 text-[var(--text-primary)]">
        <label className="block">Annonces par jour ({room} au plus)
          <input className="soir-field mt-1 w-full" type="number" inputMode="numeric" min={1} max={room} value={max || ''} onChange={(e) => setMax(Number(e.target.value))} />
        </label>
        <label className="block">À partir de
          <select className="soir-field mt-1 w-full" value={hour} onChange={(e) => setHour(Number(e.target.value))}>
            {Array.from({ length: 14 }, (_, i) => i + 8).map((h) => <option key={h} value={h}>{h} h</option>)}
          </select>
        </label>
      </div>
    </Modal>
  );
}
