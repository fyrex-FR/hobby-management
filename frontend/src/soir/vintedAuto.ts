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
  daily_limit: number;
  slots?: { hour: number; count: number }[] | null;
  allowed?: boolean;
  scout_version?: string | null;
  paused_reason: string | null;
  last_seen_at: string | null;
}

export interface AutoQueue {
  settings: AutoSettings;
  items: AutoItem[];
  published: AutoItem[];
  scout_latest?: string;
}

/** Carte allégée, avec le texte exact de l'annonce écrit par le serveur. */
export interface SoirCard {
  id: string;
  sport?: string | null;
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

export interface TeamGroup { key: string; label: string; short: string; cards: SoirCard[] }

const NICKNAMES = /(?:Trail Blazers|Hawks|Celtics|Nets|Hornets|Bulls|Cavaliers|Mavericks|Nuggets|Pistons|Warriors|Rockets|Pacers|Clippers|Lakers|Grizzlies|Heat|Bucks|Timberwolves|Pelicans|Knicks|Thunder|Magic|76ers|Suns|Kings|Spurs|Raptors|Jazz|Wizards|SuperSonics)$/;

/** Range les cartes par équipe, la plus fournie d'abord ; l'ordre des cartes est gardé. */
export function groupByTeam(cards: SoirCard[]): TeamGroup[] {
  const groups = new Map<string, TeamGroup>();
  for (const card of cards) {
    // « Music Nil » et « Music NIL » sont la même équipe.
    const label = (card.team ?? '').trim().replace(/\bnil\b/i, 'NIL') || 'Sans équipe';
    const key = fold(label);
    const group = groups.get(key) ?? { key, label, short: label.match(NICKNAMES)?.[0] ?? label, cards: [] };
    group.cards.push(card);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.cards.length - a.cards.length || a.label.localeCompare(b.label, 'fr'));
}

const parisDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
const parisHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' });

function sentOn(queue: AutoQueue, day: string): number {
  return [...queue.items, ...queue.published]
    .filter((i) => ['publishing', 'published', 'check'].includes(i.status) && i.claimed_at && parisDay.format(new Date(i.claimed_at)) === day).length;
}

/** Tant qu'aucune annonce n'est partie un jour précédent, le serveur n'en laisse partir qu'une. */
export function isTrial(queue: AutoQueue, now = new Date()): boolean {
  const today = parisDay.format(now);
  return !queue.published.some((i) => i.claimed_at && parisDay.format(new Date(i.claimed_at)) < today);
}

/** Places restantes aujourd'hui. */
function roomToday(queue: AutoQueue, now: Date): number {
  if (Number(parisHour.format(now)) >= 23) return 0;
  return Math.max(0, (isTrial(queue, now) ? 1 : queue.settings.daily_max) - sentOn(queue, parisDay.format(now)));
}

export interface Evening { key: string; label: string; items: AutoItem[] }

/** Répartit la file par soir, selon le plafond et ce qui est déjà parti aujourd'hui. */
export function planEvenings(queue: AutoQueue, now = new Date()): Evening[] {
  const max = queue.settings.daily_max;
  const today = parisDay.format(now);
  const waiting = queue.items.filter((i) => i.status === 'queued');
  const evenings: Evening[] = [];
  let left = roomToday(queue, now);
  // Midi UTC : ajouter des jours sans jamais tomber sur un changement d'heure.
  const noon = new Date(`${today}T12:00:00Z`).getTime();
  for (let day = 0, i = 0; i < waiting.length; day++, left = max) {
    if (left === 0) continue;
    const date = new Date(noon + day * 86400000);
    const label = day === 0 ? 'Ce soir' : day === 1 ? 'Demain' : longDay(parisDay.format(date));
    evenings.push({ key: parisDay.format(date), label, items: waiting.slice(i, i + left) });
    i += left;
  }
  return evenings;
}

/** Scout donne signe de vie toutes les 10 minutes quand Chrome est ouvert sur l’ordinateur. */
export function macOnline(lastSeen: string | null, now = new Date()): boolean {
  return !!lastSeen && now.getTime() - new Date(lastSeen).getTime() < 25 * 60 * 1000;
}

/** Adresse propre d'une annonce Vinted, ou null. */
export function listingUrl(value: string): string | null {
  const m = value.trim().match(/^https:\/\/(?:www\.)?vinted\.fr(\/items\/\d+(?:-[^/?#\s]+)?)\/?(?:[?#]\S*)?$/);
  return m ? `https://www.vinted.fr${m[1]}` : null;
}

/** Combien de soirs, et jusqu'à quel jour, si on ajoute `extra` cartes à la file. */
export function horizon(queue: AutoQueue, extra = 0, now = new Date()): { evenings: number; until: string } | null {
  const added = Array.from({ length: extra }, () => ({ status: 'queued' }) as AutoItem);
  const plan = planEvenings({ ...queue, items: [...queue.items, ...added] }, now);
  if (!plan.length) return null;
  const last = plan[plan.length - 1];
  return { evenings: plan.length, until: last.label === 'Ce soir' || last.label === 'Demain' ? `jusqu’à ${last.label.toLowerCase()}` : `jusqu’au ${longDay(last.key)}` };
}

function longDay(key: string): string {
  return new Date(`${key}T12:00:00Z`).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

/** Dernières ventes eBay d'une carte. « Base » ne s'écrit pas dans les titres, et seul le tirage compte (« 12/25 » → « /25 »). */
export function soldUrl(...parts: (string | null | undefined)[]): string {
  const words = parts.map((p) => (p ?? '').trim().replace(/^\d+\//, '/')).filter((p) => p && p !== 'Base');
  return `https://www.ebay.com/sch/i.html?${new URLSearchParams({ _nkw: words.join(' '), LH_Sold: '1', LH_Complete: '1' })}`;
}

/** Scout s'est déjà connecté mais n'est pas la dernière version (les anciennes n'en annoncent aucune). */
export function scoutOutdated(queue: AutoQueue): boolean {
  const { last_seen_at, scout_version } = queue.settings;
  if (!queue.scout_latest || !last_seen_at) return false;
  return !scout_version || scout_version.localeCompare(queue.scout_latest, undefined, { numeric: true }) < 0;
}
