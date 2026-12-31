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
        {slotsOf(settings).map((s) => `${s.count} à ${s.hour} h`).join(', ')}
      </button>
      {open && <Editor settings={settings} onClose={() => setOpen(false)} />}
    </>
  );
}

const slotsOf = (s: AutoSettings) => (s.slots?.length ? s.slots : [{ hour: s.start_hour, count: s.daily_max }]);
const HOURS = Array.from({ length: 14 }, (_, i) => i + 8);

function Editor({ settings, onClose }: { settings: AutoSettings; onClose: () => void }) {
  const qc = useQueryClient();
  const [slots, setSlots] = useState(slotsOf(settings));
  const save = useMutation({
    mutationFn: () => apiFetch<AutoSettings>('/vinted-auto/settings', { method: 'PUT', body: JSON.stringify({ slots }) }),
    onSuccess: () => { onClose(); return qc.invalidateQueries({ queryKey: ['vinted-auto'] }); },
    onError: (e) => toast.error('Réglage non enregistré', { description: errorMessage(e) }),
  });
  const total = slots.reduce((n, s) => n + s.count, 0);
  const valid = slots.every((s) => s.count >= 1) && new Set(slots.map((s) => s.hour)).size === slots.length && total <= settings.daily_limit;
  const change = (i: number, part: Partial<{ hour: number; count: number }>) => setSlots((all) => all.map((s, k) => (k === i ? { ...s, ...part } : s)));
  return (
    <Modal onClose={onClose} title="Rythme" subtitle="Une annonce toutes les 3 minutes, jusqu’à 23 h."
      footer={<button className="soir-big w-full" data-main="true" disabled={save.isPending || !valid} onClick={() => save.mutate()}>Enregistrer</button>}>
      <div className="space-y-3 text-[var(--text-primary)]">
        {slots.map((slot, i) => (
          <div key={i} className="flex items-end gap-2">
            <label className="flex-1">Annonces
              <input className="soir-field mt-1 w-full" type="number" inputMode="numeric" min={1} value={slot.count || ''} onChange={(e) => change(i, { count: Number(e.target.value) })} />
            </label>
            <label className="flex-1">À partir de
              <select className="soir-field mt-1 w-full" value={slot.hour} onChange={(e) => change(i, { hour: Number(e.target.value) })}>
                {HOURS.map((h) => <option key={h} value={h}>{h} h</option>)}
              </select>
            </label>
            {slots.length > 1 && <button className="soir-big !w-auto !flex-none px-3" aria-label="Retirer ce créneau" onClick={() => setSlots((all) => all.filter((_, k) => k !== i))}>×</button>}
          </div>
        ))}
        {slots.length < 3 && <button className="soir-big w-full" onClick={() => setSlots((all) => [...all, { hour: HOURS.find((h) => h > all[all.length - 1].hour) ?? 8, count: 1 }])}>Ajouter un créneau</button>}
        <p className="text-[14px] text-[var(--text-secondary)]">{total} par jour sur {settings.daily_limit} au plus.</p>
      </div>
    </Modal>
  );
}
