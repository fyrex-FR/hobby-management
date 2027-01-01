import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { Modal } from '../components/ui';
import { cdnImg } from '../lib/cdn';
import { errorMessage, toast } from '../lib/feedback';
import { compressImage } from '../lib/storage';
import { supabase } from '../lib/supabase';

const KEY = ['vinted-auto', 'photo'];

async function upload(file: File) {
  const body = new FormData();
  body.append('file', await compressImage(file), 'photo.jpg');
  const { data } = await supabase.auth.getSession();
  const response = await fetch(`${import.meta.env.VITE_API_URL ?? ''}/api/vinted-auto/photo`, {
    method: 'POST', body, headers: { Authorization: `Bearer ${data.session?.access_token ?? ''}` },
  });
  if (!response.ok) throw new Error(`Envoi refusé (${response.status})`);
  return (await response.json()) as { url: string };
}

/** 3e photo, la même sur toutes les annonces (carte de visite, conditions d'envoi…). */
export function Photo() {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();
  const { data } = useQuery<{ url: string | null }>({ queryKey: KEY, queryFn: () => apiFetch('/vinted-auto/photo'), enabled: open });
  const change = useMutation({
    mutationFn: (file: File | null): Promise<{ url: string | null }> => (file ? upload(file) : apiFetch<{ url: null }>('/vinted-auto/photo', { method: 'DELETE' })),
    onSuccess: (saved) => qc.setQueryData(KEY, saved),
    onError: (e) => toast.error('Photo non enregistrée', { description: errorMessage(e) }),
  });
  return (
    <>
      <button className="soir-col mb-2 text-[14px] text-[var(--text-secondary)] underline" onClick={() => setOpen(true)}>Ma 3e photo</button>
      {open && (
        <Modal onClose={() => setOpen(false)} title="Ma 3e photo" subtitle="Ajoutée après le recto et le verso, sur toutes les nouvelles annonces."
          footer={(
            <div className="flex w-full gap-2">
              {data?.url && <button className="soir-big" disabled={change.isPending} onClick={() => change.mutate(null)}>Retirer</button>}
              <button className="soir-big" data-main="true" disabled={change.isPending} onClick={() => input.current?.click()}>
                {change.isPending ? 'Enregistrement…' : data?.url ? 'Changer' : 'Choisir une image'}
              </button>
            </div>
          )}>
          <input ref={input} type="file" accept="image/*" hidden onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) change.mutate(file); }} />
          {data?.url
            ? <img src={cdnImg(data.url)} alt="Ta 3e photo" className="mx-auto max-h-[50vh] rounded-xl" />
            : <p className="text-[var(--text-secondary)]">{data ? 'Aucune : tes annonces partent avec deux photos.' : 'Chargement…'}</p>}
        </Modal>
      )}
    </>
  );
}
