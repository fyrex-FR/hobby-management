import { scoutOutdated } from './vintedAuto';
import { soldUrl } from './vintedAuto';
import { describe, expect, it } from 'vitest';
import type { Card } from '../types';
import { vintedText } from '../lib/vintedDraft';
import { filterCards, groupByTeam, horizon, listingUrl, macOnline, isTrial, planEvenings, type AutoItem, type AutoQueue, type AutoStatus, type SoirCard } from './vintedAuto';

const item = (n: number, status: AutoStatus = 'queued', claimed_at: string | null = null): AutoItem =>
  ({ id: `i${n}`, card_id: `c${n}`, status, position: n, vinted_url: null, error: null, claimed_at, finished_at: null, created_at: '' });
/** Une annonce déjà partie un autre soir : le régime normal s'applique. */
const OLD = item(99, 'published', '2026-12-01T18:00:00Z');
const queue = (items: AutoItem[], published: AutoItem[] = [], daily_max = 10): AutoQueue =>
  ({ settings: { enabled: true, daily_max, start_hour: 19, daily_limit: 10, paused_reason: null, last_seen_at: null }, items, published: [...published, OLD] });

describe('Vinted du soir', () => {
  it('coupe la file en soirs de 10', () => {
    const plan = planEvenings(queue(Array.from({ length: 23 }, (_, n) => item(n))), new Date('2026-12-30T12:00:00Z'));
    expect(plan.map((e) => [e.label, e.items.length])).toEqual([['Ce soir', 10], ['Demain', 10], ['vendredi 1 janvier', 3]]);
  });

  it('retire ce qui est déjà parti ce soir, y compris le doute', () => {
    const at = '2026-12-30T18:05:00Z';
    const plan = planEvenings(queue([item(1, 'check', at), item(2), item(3), item(4)], [item(9, 'published', at)], 3), new Date('2026-12-30T18:30:00Z'));
    expect(plan.map((e) => [e.label, e.items.length])).toEqual([['Ce soir', 1], ['Demain', 2]]);
  });

  it('après 23 h ou plafond atteint, commence demain', () => {
    expect(planEvenings(queue([item(1)]), new Date('2026-12-30T22:10:00Z'))[0].label).toBe('Demain');
    expect(planEvenings(queue([item(1)], [item(2, 'published', '2026-12-30T18:00:00Z')], 1), new Date('2026-12-30T18:30:00Z'))[0].label).toBe('Demain');
  });

  it('premier soir : une seule carte, puis 10', () => {
    const noon = new Date('2026-12-30T12:00:00Z');
    const fresh = { ...queue(Array.from({ length: 12 }, (_, n) => item(n))), published: [] };
    expect(isTrial(fresh, noon)).toBe(true);
    expect(planEvenings(fresh, noon).map((e) => e.items.length)).toEqual([1, 10, 1]);
    const sent = { ...fresh, published: [item(50, 'published', '2026-12-30T18:00:00Z')] };
    expect(planEvenings(sent, new Date('2026-12-30T18:30:00Z')).map((e) => [e.label, e.items.length])).toEqual([['Demain', 10], ['vendredi 1 janvier', 2]]);
  });

  it('dit jusqu’à quand la file tient', () => {
    const noon = new Date('2026-12-30T12:00:00Z');
    const n = (k: number) => queue(Array.from({ length: k }, (_, i) => item(i)));
    expect(horizon(n(0), 0, noon)).toBeNull();
    expect(horizon(n(7), 0, noon)).toEqual({ evenings: 1, until: 'jusqu’à ce soir' });
    expect(horizon(n(0), 100, noon)).toEqual({ evenings: 10, until: 'jusqu’au vendredi 8 janvier' });
    expect(horizon(n(95), 10, noon)).toEqual({ evenings: 11, until: 'jusqu’au samedi 9 janvier' });
  });

  it('cherche sans accents et trie', () => {
    const c = (id: string, player: string, price: number, publishable = true) =>
      ({ id, player, price, publishable, created_at: id, team: null, year: '2024-25', set_name: 'Mosaic', variant: null, numbered: null }) as SoirCard;
    const cards = [c('1', 'Luka Dončić', 5), c('2', 'Jamal Shead', 2), c('3', 'Luka Garza', 9, false)];
    expect(filterCards(cards, 'doncic mosaic', 'recent').map((x) => x.id)).toEqual(['1']);
    expect(filterCards(cards, '', 'low').map((x) => x.id)).toEqual(['2', '1']);
    expect(filterCards(cards, 'luka', 'high').map((x) => x.id)).toEqual(['1']);
  });

  it('range par équipe, la plus fournie d’abord', () => {
    const c = (id: string, team: string | null) => ({ id, team }) as SoirCard;
    const groups = groupByTeam([c('1', 'Music Nil'), c('2', null), c('3', 'Portland Trail Blazers'), c('4', 'Music NIL'), c('5', 'Philadelphia 76ers'), c('6', 'Virtus Bologna')]);
    expect(groups.map((g) => [g.label, g.short, g.cards.map((x) => x.id).join()])).toEqual([
      ['Music NIL', 'Music NIL', '1,4'], ['Philadelphia 76ers', '76ers', '5'], ['Portland Trail Blazers', 'Trail Blazers', '3'],
      ['Sans équipe', 'Sans équipe', '2'], ['Virtus Bologna', 'Virtus Bologna', '6'],
    ]);
  });

  it('reconnaît un lien d’annonce', () => {
    expect(listingUrl(' https://www.vinted.fr/items/123-carte?utm=x ')).toBe('https://www.vinted.fr/items/123-carte');
    expect(listingUrl('https://www.vinted.fr/member/1')).toBeNull();
  });

  it('sait si le Mac répond', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    expect(macOnline('2026-12-30T11:50:00Z', now)).toBe(true);
    expect(macOnline('2026-12-30T11:00:00Z', now)).toBe(false);
    expect(macOnline(null, now)).toBe(false);
  });

  it('écrit la même annonce que le serveur', () => {
    expect(vintedText({
      player: 'JT Toppin', team: 'NIL Men', year: '2025-26', brand: 'Topps', set_name: 'Topps Topps Chrome', card_number: 'No. AE-JTT',
      parallel_name: 'Base', is_rookie: true, grading_company: 'PSA', grading_grade: '10',
    } as Card)).toEqual({
      title: 'JT Toppin 2025-26 Topps Chrome',
      description: 'JT Toppin\nTopps Chrome 2025-26\nCarte #AE-JTT\nRookie card\nGradée PSA 10\n\nMes autres cartes :\n#fyrex_jttoppin #fyrex_nilmen #fyrex_toppstoppschrome',
    });
  });
});

describe('soldUrl', () => {
  it('cherche les ventes terminées, sans « Base » ni numéro d’exemplaire', () => {
    const url = new URL(soldUrl('2023-24', 'Hoops', 'Devin Booker', 'Base', '96/149', null));
    expect(url.searchParams.get('_nkw')).toBe('2023-24 Hoops Devin Booker /149');
    expect(url.searchParams.get('LH_Sold')).toBe('1');
  });
});

describe('scoutOutdated', () => {
  const at = (scout_version: string | null, last_seen_at: string | null = '2027-01-01') =>
    scoutOutdated({ settings: { scout_version, last_seen_at }, scout_latest: '2.14.10' } as never);
  it('compare les versions nombre par nombre', () => {
    expect([at('2.14.9'), at('2.14.10'), at(null), at(null, null)]).toEqual([true, false, true, false]);
  });
});
