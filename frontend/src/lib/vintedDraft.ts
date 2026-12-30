import type { Card } from '../types';
import { cdnImg } from './cdn';
import { addVintedHashtags } from './vintedHashtags';
import { prepareVintedPhotos } from './vintedPhotoBadge';

export interface VintedDraft {
  cardId: string;
  title: string;
  description: string;
  price: number;
  brand: string;
  photos: string[];
}

async function toBase64(url: string): Promise<string | null> {
  try {
    // Card images live on R2. Browsers can display them cross-origin, but a
    // direct fetch may be rejected by CORS. Use the Pages same-origin proxy so
    // recto and verso are both available to the extension.
    const response = await fetch(cdnImg(url) ?? url);
    if (!response.ok) return null;
    const blob = await response.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/** « Panini Mosaic » ; le set contient parfois déjà la marque (« Topps Chrome »). */
function productName(card: Card): string {
  const brand = (card.brand ?? '').trim();
  const set = (card.set_name ?? '').trim();
  if (brand && set.toLowerCase().startsWith(brand.toLowerCase())) {
    const rest = set.slice(brand.length).trim();
    // « Topps Topps Chrome » en base : une seule fois la marque.
    return rest.toLowerCase().startsWith(brand.toLowerCase()) ? rest : set;
  }
  return [brand, set].filter(Boolean).join(' ');
}

/** Titre et description d'une annonce. Mêmes règles que `backend/services/vinted_draft.py`. */
export function vintedText(card: Card): { title: string; description: string } {
  const parallel = card.parallel_name && card.parallel_name !== 'Base' ? card.parallel_name : null;
  const product = productName(card);
  const team = card.team && !card.team.toUpperCase().startsWith('NIL') ? card.team : null;
  const number = (card.card_number ?? '').trim().replace(/^(?:no\.?\s+|n°\s*|#\s*)/i, '');
  const lines = [
    [card.player, team].filter(Boolean).join(', '),
    [product, card.year].filter(Boolean).join(' '),
    card.insert_name ? `Insert : ${card.insert_name}` : null,
    parallel ? `Version : ${parallel}` : null,
    number ? `Carte #${number}` : null,
    card.numbered ? `Numérotée ${card.numbered}` : null,
    card.is_rookie ? 'Rookie card' : null,
    card.grading_company && card.grading_grade ? `Gradée ${card.grading_company} ${card.grading_grade}` : null,
    card.condition_notes ? `État : ${card.condition_notes}` : null,
  ];
  return {
    title: [card.player, card.year, product, card.insert_name, parallel, card.numbered].filter(Boolean).join(' '),
    description: addVintedHashtags(lines.filter(Boolean).join('\n'), {
      player: card.player, team: card.team, series: card.set_name || card.brand,
    }),
  };
}

export async function buildVintedDraft(card: Card): Promise<VintedDraft> {
  const sourcePhotos = (await Promise.all(
    [card.image_front_url, card.image_back_url].filter(Boolean).map((url) => toBase64(url!)),
  )).filter(Boolean) as string[];
  const photos = await prepareVintedPhotos(sourcePhotos, card.numbered);
  return {
    cardId: card.id,
    ...vintedText(card),
    price: card.vinted_price ?? card.price ?? 0,
    brand: card.brand ?? '',
    photos,
  };
}

export function openVintedDraft(draft: VintedDraft) {
  const encoded = encodeURIComponent(JSON.stringify(draft));
  window.open(`https://www.vinted.fr/items/new#vinted_pending=${encoded}`, '_blank');
}
