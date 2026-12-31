import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { Modal } from '../components/ui';
import { errorMessage, toast } from '../lib/feedback';

interface Style { template: string; preview: string }

const KEY = ['vinted-auto', 'description'];
const VARIABLES = ['joueur', 'equipe', 'produit', 'annee', 'insert', 'version', 'numero', 'tirage', 'rookie', 'grade', 'etat', 'joueur_tag', 'equipe_tag', 'serie_tag'];

/** Modèle de description des annonces, propre à chaque compte. */
export function Description() {
  const [open, setOpen] = useState(false);
  const { data } = useQuery<Style>({ queryKey: KEY, queryFn: () => apiFetch<Style>('/vinted-auto/description'), enabled: open });
  return (
    <>
      <button className="soir-col mb-2 text-[14px] text-[var(--text-secondary)] underline" onClick={() => setOpen(true)}>Texte de mes annonces</button>
      {open && data && <Editor data={data} onClose={() => setOpen(false)} />}
    </>
  );
}

function Editor({ data, onClose }: { data: Style; onClose: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState(data.template);
  const save = useMutation({
    mutationFn: () => apiFetch<Style>('/vinted-auto/description', { method: 'PUT', body: JSON.stringify({ template: text }) }),
    onSuccess: (saved) => {
      qc.setQueryData(KEY, saved);
      toast.success('Texte enregistré');
      return qc.invalidateQueries({ queryKey: ['vinted-auto', 'cards'] });
    },
    onError: (e) => toast.error('Texte non enregistré', { description: errorMessage(e) }),
  });
  return (
    <Modal onClose={onClose} title="Texte de mes annonces" subtitle="Laisse vide pour le texte standard."
      footer={<button className="soir-big w-full" data-main="true" disabled={save.isPending} onClick={() => save.mutate()}>Enregistrer</button>}>
      <div className="space-y-3 text-[var(--text-primary)]">
        <textarea className="soir-field !h-48 w-full !py-3" aria-label="Modèle de description" value={text} maxLength={1500}
          placeholder={'{joueur}, {equipe}\n{produit} {annee}\nVersion : {version}\n\n#monpseudo_{joueur_tag}'} onChange={(e) => setText(e.target.value)} />
        <div className="flex flex-wrap gap-1.5">
          {VARIABLES.map((v) => <button key={v} className="rounded-md bg-[var(--bg-elevated)] px-2 py-1 text-[14px]" onClick={() => setText((t) => `${t}{${v}}`)}>{v}</button>)}
        </div>
        <p className="text-[13px] text-[var(--text-secondary)]">Une ligne dont les variables sont vides disparaît.</p>
        <p className="whitespace-pre-line rounded-xl bg-[var(--bg-elevated)] p-3 text-[14px]">{data.preview}</p>
        <p className="text-[13px] text-[var(--text-secondary)]">Exemple avec le texte enregistré.</p>
      </div>
    </Modal>
  );
}
