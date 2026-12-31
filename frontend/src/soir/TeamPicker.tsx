import { useState } from 'react';
import { Modal } from '../components/ui';
import type { TeamGroup } from './vintedAuto';

/** Sur ordinateur : les équipes dans une liste à cocher, au lieu d'un mur de boutons. */
export function TeamPicker({ teams, picked, onChange }: { teams: TeamGroup[]; picked: string[]; onChange: (keys: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const chosen = teams.filter((t) => picked.includes(t.key));
  const listed = teams
    .filter((t) => t.label.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => a.label.localeCompare(b.label, 'fr'));
  return (
    <>
      <button className="soir-field soir-picker px-4" onClick={() => { setSearch(''); setOpen(true); }}>
        {chosen.length === 0 ? 'Toutes les équipes' : chosen.length === 1 ? chosen[0].short : `${chosen.length} équipes`}
      </button>
      {open && (
        <Modal onClose={() => setOpen(false)} title="Équipes" subtitle={chosen.length ? `${chosen.length} cochée${chosen.length > 1 ? 's' : ''}` : 'Rien de coché : toutes les équipes'}
          footer={(
            <div className="flex w-full gap-2">
              <button className="soir-big" disabled={!picked.length} onClick={() => onChange([])}>Tout décocher</button>
              <button className="soir-big" data-main="true" onClick={() => setOpen(false)}>Voir les cartes</button>
            </div>
          )}>
          <div className="space-y-2 text-[var(--text-primary)]">
            <input className="soir-field w-full px-4" type="search" placeholder="Chercher une équipe" aria-label="Chercher une équipe" value={search} onChange={(e) => setSearch(e.target.value)} />
            {listed.map((t) => (
              <label key={t.key} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-[var(--bg-elevated)]">
                <input type="checkbox" className="h-5 w-5" checked={picked.includes(t.key)} onChange={(e) => onChange(e.target.checked ? [...picked, t.key] : picked.filter((k) => k !== t.key))} />
                <span className="flex-1">{t.label}</span>
                <span className="tabular-nums text-[var(--text-secondary)]">{t.cards.length}</span>
              </label>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}
