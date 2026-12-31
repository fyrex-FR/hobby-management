import { supabase } from '../lib/supabase';
import { toast } from '../lib/feedback';

/** Téléchargement de l'extension, réservé aux comptes à qui l'accès a été ouvert. */
export function ScoutDownload() {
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
  return <button className="soir-col mb-2 text-[14px] text-[var(--text-secondary)] underline" onClick={download}>Télécharger l’extension Scout</button>;
}
