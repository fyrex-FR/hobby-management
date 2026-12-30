import type { Card } from '../types';

export type AutoStatus = 'queued' | 'publishing' | 'published' | 'check' | 'failed';

export interface AutoItem {
  id: string;
  card_id: string;
  status: AutoStatus;
  position: number;
  vinted_url: string | null;
  error: string | null;
  claimed_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface AutoSettings {
  enabled: boolean;
  daily_max: number;
  start_hour: number;
  paused_reason: string | null;
  last_seen_at: string | null;
}

export interface AutoQueue {
  settings: AutoSettings;
  items: AutoItem[];
  published: AutoItem[];
}

/** Même règle que le serveur : photo, prix, en vente ou en collection, pas déjà sur Vinted. */
export function isPublishable(card: Card): boolean {
  return !card.vinted_url && !!card.image_front_url
    && (card.status === 'a_vendre' || card.status === 'collection')
    && (card.vinted_price ?? card.price ?? 0) > 0;
}

const parisDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
const parisHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' });

export interface Evening { key: string; label: string; items: AutoItem[] }

/** Répartit la file par soir, selon le plafond et ce qui est déjà parti aujourd'hui. */
export function planEvenings(queue: AutoQueue, now = new Date()): Evening[] {
  const { daily_max: max } = queue.settings;
  const today = parisDay.format(now);
  const sentToday = [...queue.items, ...queue.published]
    .filter((i) => ['publishing', 'published', 'check'].includes(i.status) && i.claimed_at && parisDay.format(new Date(i.claimed_at)) === today).length;
  const closed = Number(parisHour.format(now)) >= 23;
  const waiting = queue.items.filter((i) => i.status === 'queued');
  const evenings: Evening[] = [];
  let left = closed ? 0 : Math.max(0, max - sentToday);
  // Midi UTC : ajouter des jours sans jamais tomber sur un changement d'heure.
  const noon = new Date(`${today}T12:00:00Z`).getTime();
  for (let day = 0, i = 0; i < waiting.length; day++, left = max) {
    if (left === 0) continue;
    const date = new Date(noon + day * 86400000);
    const label = day === 0 ? 'Ce soir' : day === 1 ? 'Demain' : date.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
    evenings.push({ key: parisDay.format(date), label, items: waiting.slice(i, i + left) });
    i += left;
  }
  return evenings;
}

/** Scout donne signe de vie toutes les 10 minutes quand Chrome est ouvert sur le Mac. */
export function macOnline(lastSeen: string | null, now = new Date()): boolean {
  return !!lastSeen && now.getTime() - new Date(lastSeen).getTime() < 25 * 60 * 1000;
}

/** Adresse propre d'une annonce Vinted, ou null. */
export function listingUrl(value: string): string | null {
  const m = value.trim().match(/^https:\/\/(?:www\.)?vinted\.fr(\/items\/\d+(?:-[^/?#\s]+)?)\/?(?:[?#]\S*)?$/);
  return m ? `https://www.vinted.fr${m[1]}` : null;
}
