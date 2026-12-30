import { describe, expect, it } from 'vitest';
import type { Card } from '../types';
import { vintedText } from '../lib/vintedDraft';
import { filterCards, listingUrl, macOnline, nextRoom, planEvenings, type AutoItem, type AutoQueue, type AutoStatus, type SoirCard } from './vintedAuto';

const item = (n: number, status: AutoStatus = 'queued', claimed_at: string | null = null): AutoItem =>
  ({ id: `i${n}`, card_id: `c${n}`, status, position: n, vinted_url: null, error: null, claimed_at, finished_at: null, created_at: '' });
const queue = (items: AutoItem[], published: AutoItem[] = [], daily_max = 10): AutoQueue =>
  ({ settings: { enabled: true, daily_max, start_hour: 19, paused_reason: null, last_seen_at: null }, items, published });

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

  it('dit combien de places restent, et pour quel soir', () => {
    const noon = new Date('2026-12-30T12:00:00Z');
    const n = (k: number) => queue(Array.from({ length: k }, (_, i) => item(i)));
    expect(nextRoom(n(0), noon)).toEqual({ label: 'ce soir', count: 10 });
    expect(nextRoom(n(7), noon)).toEqual({ label: 'ce soir', count: 3 });
    expect(nextRoom(n(10), noon)).toEqual({ label: 'demain', count: 10 });
    expect(nextRoom(n(14), noon)).toEqual({ label: 'demain', count: 6 });
    expect(nextRoom(queue([], [item(1, 'published', '2026-12-30T18:00:00Z')]), new Date('2026-12-30T18:30:00Z'))).toEqual({ label: 'ce soir', count: 9 });
  });

  it('cherche sans accents et trie', () => {
    const c = (id: string, player: string, price: number, publishable = true) =>
      ({ id, player, price, publishable, created_at: id, team: null, year: '2024-25', set_name: 'Mosaic', variant: null, numbered: null }) as SoirCard;
    const cards = [c('1', 'Luka Dončić', 5), c('2', 'Jamal Shead', 2), c('3', 'Luka Garza', 9, false)];
    expect(filterCards(cards, 'doncic mosaic', 'recent').map((x) => x.id)).toEqual(['1']);
    expect(filterCards(cards, '', 'low').map((x) => x.id)).toEqual(['2', '1']);
    expect(filterCards(cards, 'luka', 'high').map((x) => x.id)).toEqual(['1']);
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
