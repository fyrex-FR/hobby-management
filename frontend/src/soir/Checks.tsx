import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { Modal } from '../components/ui';
import { cdnImg } from '../lib/cdn';
import { errorMessage, toast } from '../lib/feedback';
import { soldUrl } from './vintedAuto';

interface Check {
  id: string; player: string | null; numbered: string | null; set_name: string | null; year: string | null; insert: string | null; front: string | null; back: string | null;
  current: string; proposed: string; image: string | null; price: number | null; new_price: number | null; sales: number | null;
}

const KEY = ['vinted-auto', 'checks'];
const euro = (n: number | null) => `${Number(n ?? 0).toLocaleString('fr-FR')} €`;

/** Versions à confirmer : ta photo à côté de celle d'eBay, un tap pour renommer. */
export function Checks() {
  const qc = useQueryClient();
  const { data = [] } = useQuery<Check[]>({ queryKey: KEY, queryFn: () => apiFetch<Check[]>('/vinted-auto/checks'), staleTime: 5 * 60000 });
  const [open, setOpen] = useState(false);
  const [skipped, setSkipped] = useState<string[]>([]);
  const answer = useMutation({
    mutationFn: ({ id, ok }: { id: string; ok: boolean }) => apiFetch<void>(`/vinted-auto/checks/${id}`, { method: 'POST', body: JSON.stringify({ ok }) }),
    onSuccess: (_, { id }) => {
      qc.setQueryData<Check[]>(KEY, (old) => old?.filter((c) => c.id !== id));
      return qc.invalidateQueries({ queryKey: ['vinted-auto', 'cards'] });
    },
    onError: (e) => { toast.error('Réponse non enregistrée', { description: errorMessage(e) }); return qc.invalidateQueries({ queryKey: KEY }); },
  });
  const left = data.filter((c) => !skipped.includes(c.id));
  const card = left[0];
  if (!data.length) return null;
  return (
    <div className="soir-col">
      <button className="soir-big mb-2 w-full" onClick={() => { setSkipped([]); setOpen(true); }}>{data.length} carte{data.length > 1 ? 's' : ''} à vérifier</button>
      {open && (
        <Modal
          onClose={() => setOpen(false)} title={card ? card.player ?? 'Carte' : 'C’est tout pour le moment'}
          subtitle={card ? [card.set_name, card.numbered].filter(Boolean).join(', ') : `${data.length} remise${data.length > 1 ? 's' : ''} à plus tard`}
          footer={card && (
            <div className="flex w-full gap-2">
              <button className="soir-big" disabled={answer.isPending} onClick={() => answer.mutate({ id: card.id, ok: false })}>Non</button>
              <button className="soir-big" disabled={answer.isPending} onClick={() => setSkipped((s) => [...s, card.id])}>Plus tard</button>
              <button className="soir-big" data-main="true" disabled={answer.isPending} onClick={() => answer.mutate({ id: card.id, ok: true })}>Oui</button>
            </div>
          )}
        >
          {card && (
            <div className="space-y-3 text-[var(--text-primary)]">
              <div className="grid grid-cols-2 gap-2">
                {[{ src: cdnImg(card.front), label: 'Ta carte' }, { src: card.image, label: 'eBay' }].map((p) => (
                  <figure key={p.label}>
                    {p.src ? <img src={p.src} alt={p.label} className="aspect-[3/4] w-full rounded-xl bg-[var(--bg-elevated)] object-contain" /> : <div className="aspect-[3/4] rounded-xl bg-[var(--bg-elevated)]" />}
                    <figcaption className="pt-1 text-center text-[14px] text-[var(--text-secondary)]">{p.label}</figcaption>
                  </figure>
                ))}
              </div>
              {card.current === card.proposed
                ? <p className="text-[18px] font-bold">Bien « {card.proposed} » ?</p>
                : <p className="text-[18px] font-bold leading-snug"><s className="font-normal text-[var(--text-secondary)]">{card.current}</s> {card.proposed} ?</p>}
              <p className="text-[15px] text-[var(--text-secondary)]">
                {card.new_price == null ? `Aucune vente trouvée, ton prix reste à ${euro(card.price)}.` : `Si oui : ${euro(card.price)} devient ${euro(card.new_price)} (${card.sales} vente${(card.sales ?? 0) > 1 ? 's' : ''}).`}
              </p>
              <div className="flex gap-2">
                {[...new Set([card.proposed, card.current])].map((name) => (
                  <a key={name} className="soir-big flex flex-col items-center justify-center text-center" href={soldUrl(card.year, card.set_name, card.player, card.insert, name, card.numbered)} target="_blank" rel="noreferrer">
                    <span>Vendus eBay</span>
                    <span className="text-[13px] font-normal text-[var(--text-secondary)]">{name}</span>
                  </a>
                ))}
              </div>
              {card.back && <img src={cdnImg(card.back)} alt="Verso de ta carte" className="w-full rounded-xl" />}
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
