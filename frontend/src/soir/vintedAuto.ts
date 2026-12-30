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

/** Carte allégée, avec le texte exact de l'annonce écrit par le serveur. */
export interface SoirCard {
  id: string;
  player: string | null;
  team: string | null;
  year: string | null;
  set_name: string | null;
  variant: string | null;
  numbered: string | null;
  front: string | null;
  back: string | null;
  created_at: string;
  price: number | null;
  title: string;
  description: string;
  /** Encore à vendre et pas sur Vinted. */
  publishable: boolean;
}

export type Sort = 'recent' | 'high' | 'low' | 'player';

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function filterCards(cards: SoirCard[], search: string, sort: Sort): SoirCard[] {
  const words = fold(search).split(/\s+/).filter(Boolean);
  const list = cards.filter((c) => {
    if (!c.publishable) return false;
    const text = fold([c.player, c.team, c.year, c.set_name, c.variant, c.numbered].filter(Boolean).join(' '));
    return words.every((w) => text.includes(w));
  });
  const last = (c: SoirCard) => fold(c.player ?? '').split(' ').slice(-1)[0];
  const by: Record<Sort, (a: SoirCard, b: SoirCard) => number> = {
    recent: (a, b) => b.created_at.localeCompare(a.created_at),
    high: (a, b) => (b.price ?? 0) - (a.price ?? 0),
    low: (a, b) => (a.price ?? 0) - (b.price ?? 0),
    player: (a, b) => last(a).localeCompare(last(b), 'fr'),
  };
  return list.sort(by[sort]);
}

/** Places libres dans la prochaine soirée incomplète, pour le bouton « Compléter ». */
export function nextRoom(queue: AutoQueue, now = new Date()): { label: string; count: number } {
  const evenings = planEvenings(queue, now);
  const lastEvening = evenings[evenings.length - 1];
  const probe = planEvenings({ ...queue, items: [...queue.items, { status: 'queued' } as AutoItem] }, now);
  const target = probe[probe.length - 1];
  const capacity = eveningCapacity(queue, target.key, now);
  const used = lastEvening?.key === target.key ? lastEvening.items.length : 0;
  return { label: target.label.toLowerCase(), count: capacity - used };
}

const parisDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
const parisHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' });

function sentOn(queue: AutoQueue, day: string): number {
  return [...queue.items, ...queue.published]
    .filter((i) => ['publishing', 'published', 'check'].includes(i.status) && i.claimed_at && parisDay.format(new Date(i.claimed_at)) === day).length;
}

function eveningCapacity(queue: AutoQueue, day: string, now: Date): number {
  if (day !== parisDay.format(now)) return queue.settings.daily_max;
  return Number(parisHour.format(now)) >= 23 ? 0 : Math.max(0, queue.settings.daily_max - sentOn(queue, day));
}

export interface Evening { key: string; label: string; items: AutoItem[] }

/** Répartit la file par soir, selon le plafond et ce qui est déjà parti aujourd'hui. */
export function planEvenings(queue: AutoQueue, now = new Date()): Evening[] {
  const max = queue.settings.daily_max;
  const today = parisDay.format(now);
  const waiting = queue.items.filter((i) => i.status === 'queued');
  const evenings: Evening[] = [];
  let left = eveningCapacity(queue, today, now);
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
