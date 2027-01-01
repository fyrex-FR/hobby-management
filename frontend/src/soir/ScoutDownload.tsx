import { supabase } from '../lib/supabase';
import { toast } from '../lib/feedback';

async function download() {
  const { data } = await supabase.auth.getSession();
  const response = await fetch(`${import.meta.env.VITE_API_URL ?? ''}/api/vinted-auto/scout.zip`, {
    headers: { Authorization: `Bearer ${data.session?.access_token ?? ''}` },
  });
  if (!response.ok) { toast.error('Téléchargement impossible'); return; }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(await response.blob());
  link.download = 'scout.zip';
  link.click();
  URL.revokeObjectURL(link.href);
}

/** Téléchargement de l'extension, réservé aux comptes à qui l'accès a été ouvert. */
export function ScoutDownload() {
  return <button className="soir-col mb-2 text-[14px] text-[var(--text-secondary)] underline" onClick={download}>Télécharger l’extension Scout</button>;
}

/** Bandeau quand l'extension installée est en retard. */
export function ScoutUpdate({ latest }: { latest: string }) {
  return (
    <div className="soir-col mb-2" role="status">
      <div className="rounded-xl border border-[var(--accent)] bg-[var(--bg-elevated)] p-3 text-[14px]">
        <p className="font-bold">Scout n’est pas à jour (dernière version : {latest})</p>
        <p className="mt-1 text-[var(--text-secondary)]">Sur ton ordinateur : télécharge, remplace les fichiers de ton dossier scout, puis clique sur ↻ dans chrome://extensions.</p>
        <button className="soir-big mt-2 w-full" data-main="true" onClick={download}>Télécharger la mise à jour</button>
      </div>
    </div>
  );
}
