import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpToLine, Check, ChevronDown, ExternalLink, Minus, Plus, RotateCcw, X } from 'lucide-react';
import { Modal, Spinner } from '../components/ui';
import { cdnImg } from '../lib/cdn';
import { confirmDialog, promptDialog, toast } from '../lib/feedback';
import './soir.css';
import { Checks } from './Checks';
import { Description } from './Description';
import { Pace } from './Pace';
import { Photo } from './Photo';
import { ScoutDownload, ScoutUpdate } from './ScoutDownload';
import { TeamPicker } from './TeamPicker';
import { useAdd, useClear, useMove, useQueue, useRemove, useRemoveCards, useSaveCard, useSoirCards, useSwitch } from './useSoir';
import { filterCards, groupByTeam, horizon, isTrial, listingUrl, macOnline, planEvenings, type AutoItem, type AutoQueue, type SoirCard, type Sort, soldUrl, scoutOutdated } from './vintedAuto';

const euro = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const cartes = (n: number) => `${n} carte${n > 1 ? 's' : ''}`;
const metaOf = (c: SoirCard) => [c.set_name, c.variant, c.numbered].filter(Boolean).join(', ');
const PAGE = 30;
/** Miniature légère (~30 Ko au lieu de 300) ; la fiche montre la vraie photo. */
const thumb = (url: string | null) => url?.replace(/^https:\/\/images\.cardvaults\.app\/([^?]+).*$/, `${import.meta.env.VITE_API_URL ?? ''}/api/vinted-auto/thumb/$1`);

/** Page /soir : on charge la file en vrac une fois par semaine, Scout la vide à 10 cartes par soir. */
export default function SoirApp() {
  const { data: queue, error: queueError } = useQueue();
  const { data: cards, error: cardsError } = useSoirCards();
  if (queueError || cardsError) {
    return (
      <div className="soir items-center justify-center gap-4 px-8 text-center">
        <p className="text-[17px]">La liste n’a pas pu être chargée.</p>
        <button className="soir-go" onClick={() => window.location.reload()}>Réessayer</button>
      </div>
    );
  }
  if (!queue || !cards) return <div className="soir justify-center"><Spinner label="Chargement des cartes…" /></div>;
  return <Soir queue={queue} cards={cards} />;
}

function Soir({ queue, cards }: { queue: AutoQueue; cards: SoirCard[] }) {
  const add = useAdd();
  const remove = useRemove();
  const removeCards = useRemoveCards();
  const [picked, setPicked] = useState<string[]>([]);
  const [sport, setSport] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<Sort>('recent');
  const [limit, setLimit] = useState(PAGE);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [showQueue, setShowQueue] = useState(false);
  const [showBulk, setShowBulk] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  const byId = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const itemOf = useMemo(() => new Map(queue.items.map((i) => [i.card_id, i])), [queue]);
  const evenings = planEvenings(queue);
  /** Rang affiché sur la carte : « 3 » ce soir, « dem. » ou « 2 janv. » ensuite. */
  const rankOf = new Map(evenings.flatMap((e) => e.items.map((i, n) => [i.card_id, e.label === 'Ce soir' ? String(n + 1) : e.label === 'Demain' ? 'dem.' : shortDay(e.key)] as const)));
  /** Sports présents, le plus fourni d'abord. Le choix n'apparaît qu'à partir de deux. */
  const sports = useMemo(() => {
    const count = new Map<string, number>();
    for (const c of cards) if (c.publishable && c.sport) count.set(c.sport, (count.get(c.sport) ?? 0) + 1);
    return [...count].sort((x, y) => y[1] - x[1]);
  }, [cards]);
  const pool = useMemo(() => (sport ? cards.filter((c) => c.sport === sport) : cards), [cards, sport]);
  // Les boutons d'équipe gardent leur place quand on cherche ou qu'on trie.
  const teams = useMemo(() => groupByTeam(pool.filter((c) => c.publishable)), [pool]);
  const current = picked.length === 1 ? teams.find((t) => t.key === picked[0]) : undefined;
  const groups = useMemo(() => {
    const found = groupByTeam(filterCards(pool, search, sort));
    const order = new Map(teams.map((t, i) => [t.key, i]));
    return found.filter((g) => !picked.length || picked.includes(g.key)).sort((a, b) => order.get(a.key)! - order.get(b.key)!);
  }, [pool, search, sort, teams, picked]);
  const shown = useMemo(() => {
    if (groups.length === 1) return groups[0].cards;
    const ids = new Set(groups.flatMap((g) => g.cards.map((c) => c.id)));
    return filterCards(pool, search, sort).filter((c) => ids.has(c.id));
  }, [groups, pool, search, sort]);
  /** Groupes coupés à `limit` cartes au total. */
  const visible = groups.map((g, i) => {
    const before = groups.slice(0, i).reduce((n, x) => n + x.cards.length, 0);
    return { ...g, slice: g.cards.slice(0, Math.max(0, limit - before)) };
  }).filter((g) => g.slice.length);
  const free = shown.filter((c) => !itemOf.has(c.id));
  const problems = queue.items.filter((i) => i.status === 'check' || i.status === 'failed');

  // La suite se charge en approchant du bas : jamais 200 photos d'un coup sur le téléphone.
  useEffect(() => {
    const target = sentinel.current;
    if (!target) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) setLimit((n) => n + PAGE); }, { root: scroller.current, rootMargin: '800px' });
    io.observe(target);
    return () => io.disconnect();
  }, [shown.length, limit]);

  function restart() { setLimit(PAGE); scroller.current?.scrollTo(0, 0); }

  function toggle(card: SoirCard) {
    const item = itemOf.get(card.id);
    if (!item) add.mutate([card.id]);
    else if (item.status === 'queued' && !item.id.startsWith('tmp-')) remove.mutate(item.id);
    else if (item.status !== 'queued') setShowQueue(true);
  }

  function toggleTeam(list: SoirCard[]) {
    const missing = list.filter((c) => !itemOf.has(c.id)).map((c) => c.id);
    if (missing.length) add.mutate(missing, { onSuccess: ({ added }) => toast.success(`${cartes(added)} dans la file`) });
    else removeCards.mutate(list.map((c) => c.id));
  }

  function addBulk(count: number) {
    setShowBulk(false);
    add.mutate(free.slice(0, count).map((c) => c.id), { onSuccess: ({ added }) => toast.success(`${cartes(added)} dans la file`) });
  }

  const detail = detailId ? byId.get(detailId) : undefined;
  return (
    <div className="soir" data-paused={!queue.settings.enabled}>
      <Header queue={queue} evenings={evenings} problems={problems.length} byId={byId} onOpen={() => setShowQueue(true)} />
      {scoutOutdated(queue) && <ScoutUpdate latest={queue.scout_latest!} />}
      <Checks />
      <Pace settings={queue.settings} />
      <Description />
      <Photo />
      {queue.settings.allowed && <ScoutDownload />}

      <div ref={scroller} className="soir-scroll">
        <div className="soir-col">
          {shown.length === 0 && (
            <p className="px-6 py-16 text-center text-[16px] leading-snug text-[var(--text-secondary)]">
              {search ? `Aucune carte pour « ${search} »${current ? ` chez ${current.short}` : ''}.` : 'Aucune carte prête. Mets une carte « à vendre » dans CardVaults, avec une photo et un prix.'}
            </p>
          )}
          {visible.map((group) => {
            const missing = group.cards.filter((c) => !itemOf.has(c.id)).length;
            const total = group.cards.reduce((sum, c) => sum + (c.price ?? 0), 0);
            return (
              <section key={group.key}>
                <div className="soir-team">
                  <h2 className="min-w-0 flex-1">
                    <span className="block truncate text-[18px] font-bold leading-tight">{group.label}</span>
                    <span className="block text-[14px] text-[var(--text-secondary)]">{cartes(group.cards.length)}, {euro.format(total)}</span>
                  </h2>
                  <button className="soir-team-add" data-done={!missing} disabled={add.isPending || removeCards.isPending} onClick={() => toggleTeam(group.cards)} aria-label={missing ? `Ajouter ${cartes(missing)} de ${group.label}` : `Retirer ${group.label} de la file`}>
                    {missing ? `Ajouter ${missing === group.cards.length ? 'tout' : `les ${missing}`}` : 'Tout retirer'}
                  </button>
                </div>
                <div className="soir-grid">
                  {group.slice.map((card) => {
                    const item = itemOf.get(card.id);
                    const rank = rankOf.get(card.id) ?? (item ? '!' : null);
                    return (
                      <div key={card.id} className="soir-card">
                        <button className="soir-pick" aria-pressed={!!item} aria-label={`${card.player ?? 'Carte'}, ${euro.format(card.price ?? 0)}`} onClick={() => toggle(card)}>
                          <img src={thumb(card.front)} alt="" loading="lazy" decoding="async" />
                          {rank && <span className="soir-rank">{rank}</span>}
                        </button>
                        <button className="soir-info" aria-label={`Voir l’annonce de ${card.player ?? 'cette carte'}`} onClick={() => setDetailId(card.id)}>
                          <b>{euro.format(card.price ?? 0)}{card.numbered && <small>{card.numbered}</small>}</b>
                          <span>{card.player ?? 'Sans nom'}</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
          {shown.length > limit && <div ref={sentinel} className="h-10" />}
        </div>
      </div>

      <div className="soir-bar">
        {sports.length > 1 && (
          <div className="soir-teams" role="group" aria-label="Sport">
            <button aria-pressed={!sport} onClick={() => { setSport(null); setPicked([]); restart(); }}>Tous les sports</button>
            {sports.map(([name, count]) => (
              <button key={name} aria-pressed={sport === name} onClick={() => { setSport(name); setPicked([]); restart(); }}>{name}<span>{count}</span></button>
            ))}
          </div>
        )}
        {teams.length > 1 && (
          <div className="soir-teams soir-chips" role="group" aria-label="Équipe">
            <button aria-pressed={!picked.length} onClick={() => { setPicked([]); restart(); }}>Toutes</button>
            {teams.map((t) => {
              const left = t.cards.filter((c) => !itemOf.has(c.id)).length;
              return (
                <button key={t.key} aria-pressed={current?.key === t.key} aria-label={`${t.label}, ${left ? `${left} à ajouter` : 'tout est dans la file'}`} onClick={() => { setPicked(current?.key === t.key ? [] : [t.key]); restart(); }}>
                  {t.short}<span>{left || <Check size={15} strokeWidth={3} />}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className="soir-col flex gap-2">
          {teams.length > 1 && <TeamPicker teams={teams} picked={picked} onChange={(keys) => { setPicked(keys); restart(); }} />}
          <input className="soir-field min-w-0 flex-1 px-4" type="search" enterKeyHint="search" placeholder="Chercher" aria-label="Chercher un joueur, une équipe, un set" value={search} onChange={(e) => { setSearch(e.target.value); restart(); }} />
          <select className="soir-field w-[104px] appearance-none px-3 text-center" aria-label="Trier" value={sort} onChange={(e) => { setSort(e.target.value as Sort); restart(); }}>
            <option value="recent">Récentes</option>
            <option value="high">Prix ↓</option>
            <option value="low">Prix ↑</option>
            <option value="player">Joueur</option>
          </select>
          <button className="soir-go" disabled={!free.length || add.isPending} onClick={() => setShowBulk(true)}>En vrac</button>
        </div>
      </div>

      {showBulk && <BulkSheet queue={queue} cards={free} team={picked.length > 1 ? `${picked.length} équipes` : current?.label} filtered={search.trim()} sort={sort} onAdd={addBulk} onClose={() => setShowBulk(false)} />}
      {showQueue && <QueueSheet queue={queue} byId={byId} onClose={() => setShowQueue(false)} onDetail={(id) => { setShowQueue(false); setDetailId(id); }} />}
      {detail && <DetailSheet key={detail.id} card={detail} item={itemOf.get(detail.id)} onToggle={() => toggle(detail)} onClose={() => setDetailId(null)} />}
    </div>
  );
}

function shortDay(key: string) {
  return new Date(`${key}T12:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

const sameDay = (iso: string | null) => !!iso && new Date(iso).toDateString() === new Date().toDateString();

/* ── Haut de page : ce qui part ce soir ───────────────────── */

function Header({ queue, evenings, problems, byId, onOpen }: { queue: AutoQueue; evenings: ReturnType<typeof planEvenings>; problems: number; byId: Map<string, SoirCard>; onOpen: () => void }) {
  const toggle = useSwitch();
  const { settings } = queue;
  const tonight = evenings.find((e) => e.label === 'Ce soir')?.items ?? [];
  const sent = [...queue.published, ...queue.items].filter((i) => ['published', 'publishing', 'check'].includes(i.status) && sameDay(i.claimed_at)).reverse();
  const online = sent.filter((i) => i.status === 'published').length;
  const waiting = queue.items.filter((i) => i.status === 'queued').length;
  const until = horizon(queue);
  const slots: (AutoItem | null)[] = [...sent, ...tonight].slice(0, 10);
  while (slots.length < Math.min(10, settings.daily_max)) slots.push(null);

  const busy = sent.some((i) => i.status === 'publishing');

  const title = waiting ? `${cartes(waiting)} en file` : 'La file est vide';
  const sub = !settings.enabled ? (waiting ? 'En pause, rien ne part' : 'Ajoute des cartes, puis allume')
    : busy ? 'Publication en cours'
    : tonight.length && isTrial(queue) ? `1 seule ce soir pour tester, puis ${settings.daily_max} par soir`
    : tonight.length && until ? `${online ? `${online} en ligne, encore ${tonight.length} ce soir` : `${tonight.length} ce soir à ${settings.start_hour} h${until.evenings > 1 ? `, ${until.until}` : ''}`}`
    : online ? `${online} en ligne ce soir${until ? `, ${until.until}` : ''}`
    : waiting && until ? `Reprise demain${until.evenings > 1 ? `, ${until.until}` : ''}` : 'Ajoute des cartes pour les prochains soirs';

  return (
    <header className="soir-top">
      <div className="soir-col">
        <div className="flex items-start justify-between gap-3">
          <button className="min-w-0 flex-1 text-left" onClick={onOpen} aria-label="Voir la file">
            <h1 className="soir-title">{title}</h1>
            <p className="soir-sub">{sub}</p>
          </button>
          <button className="soir-switch" role="switch" aria-checked={settings.enabled} aria-label="Publier chaque soir" disabled={toggle.isPending} onClick={() => toggle.mutate(!settings.enabled)}><span /></button>
        </div>
        <button className="soir-windows" onClick={onOpen} aria-label="Voir la file du soir">
          {slots.map((item, i) => (
            <span key={item?.id ?? i} className="soir-window" data-lit={!!item} data-state={item?.status}>
              {item && byId.get(item.card_id)?.front && <img src={thumb(byId.get(item.card_id)!.front)} alt="" />}
            </span>
          ))}
        </button>
        {settings.paused_reason && !settings.enabled
          ? <button className="soir-alert" onClick={onOpen}><AlertTriangle size={18} className="mt-px shrink-0" /><span>{settings.paused_reason} Rallume quand c’est réglé.</span></button>
          : problems > 0
            ? <button className="soir-alert" onClick={onOpen}><AlertTriangle size={18} className="mt-px shrink-0" /><span>{cartes(problems)} à vérifier.</span></button>
            : settings.enabled && !macOnline(settings.last_seen_at) && <p className="soir-alert"><AlertTriangle size={18} className="mt-px shrink-0" /><span>L’ordinateur ne répond pas. Ouvre Chrome dessus avant {settings.start_hour} h, sinon les cartes attendent.</span></p>}
      </div>
    </header>
  );
}

/* ── Ajout en vrac ────────────────────────────────────────── */

const SORT_TEXT: Record<Sort, string> = { recent: 'les plus récentes d’abord', high: 'les plus chères d’abord', low: 'les moins chères d’abord', player: 'par joueur' };

function BulkSheet({ queue, cards, team, filtered, sort, onAdd, onClose }: { queue: AutoQueue; cards: SoirCard[]; team?: string; filtered: string; sort: Sort; onAdd: (n: number) => void; onClose: () => void }) {
  const week = queue.settings.daily_max * 7;
  const choices = [week, 100, cards.length].filter((n, i, all) => n <= cards.length && all.indexOf(n) === i).sort((x, y) => x - y);
  return (
    <Modal onClose={onClose} title="Ajouter en vrac" subtitle={`${[team, filtered && `recherche « ${filtered} »`].filter(Boolean).join(', ') || 'Toutes tes cartes à vendre'}, ${SORT_TEXT[sort]}.`}>
      <div className="space-y-2.5 text-[var(--text-primary)]">
        {choices.map((n) => {
          const end = horizon(queue, n);
          const total = cards.slice(0, n).reduce((sum, c) => sum + (c.price ?? 0), 0);
          return (
            <button key={n} className="soir-choice" onClick={() => onAdd(n)}>
              <span className="text-[19px] font-bold">{n === cards.length ? `Toutes, ${cartes(n)}` : cartes(n)}</span>
              <span className="text-[15px] text-[var(--text-secondary)]">{euro.format(total)} au total, de quoi tenir {end?.until}</span>
            </button>
          );
        })}
      </div>
    </Modal>
  );
}

/* ── Contrôle : ce qui part, soir par soir, et ce qui est parti ── */

function QueueSheet({ queue, byId, onClose, onDetail }: { queue: AutoQueue; byId: Map<string, SoirCard>; onClose: () => void; onDetail: (id: string) => void }) {
  const move = useMove();
  const remove = useRemove();
  const clear = useClear();
  const save = useSaveCard();
  const evenings = planEvenings(queue);
  const [open, setOpen] = useState<string | null>(evenings[0]?.key ?? null);
  const [tab, setTab] = useState<'next' | 'online'>('next');
  const firstId = evenings[0]?.items[0]?.id;
  const problems = queue.items.filter((i) => i.status === 'check' || i.status === 'failed');
  const waiting = queue.items.filter((i) => i.status === 'queued');
  const valueOf = (items: AutoItem[]) => euro.format(items.reduce((sum, i) => sum + (byId.get(i.card_id)?.price ?? 0), 0));

  /** Annonces parties, regroupées par jour. */
  const days = new Map<string, AutoItem[]>();
  for (const item of queue.published) {
    const day = item.finished_at ? new Date(item.finished_at).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }) : 'Date inconnue';
    days.set(day, [...(days.get(day) ?? []), item]);
  }

  /** L'annonce était bien partie : on la relie à la carte au lieu de la republier. */
  async function confirmOnline(item: AutoItem) {
    const link = await promptDialog({
      title: 'Lien de l’annonce', description: 'Dans Vinted, ouvre l’annonce, puis Partager et Copier le lien.', placeholder: 'https://www.vinted.fr/items/…', confirmLabel: 'Relier la carte',
      validate: (v) => (listingUrl(v) ? null : 'Ce n’est pas le lien d’une annonce Vinted.'),
    });
    const url = link && listingUrl(link);
    if (url) save.mutate({ id: item.card_id, vinted_url: url }, { onSuccess: () => { remove.mutate(item.id); toast.success('Carte reliée'); } });
  }

  async function empty() {
    const ok = await confirmDialog({ title: `Retirer les ${cartes(waiting.length)} de la file ?`, description: 'Les annonces déjà en ligne restent sur Vinted.', confirmLabel: 'Vider la file', danger: true });
    if (ok) clear.mutate();
  }

  const row = (item: AutoItem, actions: React.ReactNode, note?: string) => {
    const card = byId.get(item.card_id);
    const skipped = item.status === 'queued' && card && !card.publishable;
    return (
      <div key={item.id} className="soir-row">
        <button className="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => card && onDetail(card.id)}>
          <span className="h-14 w-[42px] shrink-0 overflow-hidden rounded-md bg-[var(--bg-elevated)]">{card?.front && <img src={thumb(card.front)} alt="" loading="lazy" className="h-full w-full scale-[1.3] object-cover" />}</span>
          <span className="min-w-0">
            <span className="block truncate text-[16px] font-semibold">{card?.player ?? 'Carte supprimée'}</span>
            <span className="block truncate text-[14px] text-[var(--text-secondary)]">{skipped ? 'Plus à vendre, sera sautée' : note ?? (card ? `${euro.format(card.price ?? 0)}, ${metaOf(card)}` : '')}</span>
          </span>
        </button>
        {actions}
      </div>
    );
  };

  return (
    <Modal onClose={onClose} title="Contrôle" subtitle={waiting.length ? `${cartes(waiting.length)} en file, ${valueOf(waiting)}` : 'Rien en attente'}>
      <div className="space-y-5 text-[var(--text-primary)]">
        {problems.length > 0 && (
          <section>
            <h3 className="text-[17px] font-bold">À vérifier</h3>
            {problems.map((item) => (
              <div key={item.id} className="pb-3">
                {row(item, null, item.status === 'check' ? 'Peut-être en ligne : regarde ton profil Vinted' : 'Rien n’a été publié')}
                <p className="pb-2 text-[14px] text-[var(--text-secondary)]">{item.error}</p>
                <div className="flex gap-2">
                  <button className="soir-big" onClick={() => move.mutate({ id: item.id, action: 'retry' })}><RotateCcw size={17} /> Remettre</button>
                  {item.status === 'check'
                    ? <button className="soir-big" onClick={() => confirmOnline(item)}><Check size={18} /> En ligne</button>
                    : <button className="soir-big" onClick={() => remove.mutate(item.id)}><X size={18} /> Retirer</button>}
                </div>
              </div>
            ))}
          </section>
        )}

        <div className="soir-tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'next'} onClick={() => setTab('next')}>À venir</button>
          <button role="tab" aria-selected={tab === 'online'} onClick={() => setTab('online')}>En ligne</button>
        </div>

        {tab === 'next' && (
          <div>
            {evenings.map((evening) => {
              const isOpen = open === evening.key;
              return (
                <section key={evening.key} className="border-b border-[var(--border)]">
                  <button className="soir-evening" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : evening.key)}>
                    <span className="flex w-full items-center gap-2">
                      <b className="flex-1 text-[17px] first-letter:uppercase">{evening.label}</b>
                      <span className="text-[15px] text-[var(--text-secondary)]">{cartes(evening.items.length)}, {valueOf(evening.items)}</span>
                      <ChevronDown size={18} className={`text-[var(--text-secondary)] transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                    </span>
                    {!isOpen && (
                      <span className="soir-windows !mt-2">
                        {evening.items.map((i) => <span key={i.id} className="soir-window">{byId.get(i.card_id)?.front && <img src={thumb(byId.get(i.card_id)!.front)} alt="" loading="lazy" />}</span>)}
                      </span>
                    )}
                  </button>
                  {isOpen && evening.items.map((item) => row(item, (
                    <span className="flex">
                      <button className="soir-icon" disabled={item.id === firstId || item.id.startsWith('tmp-')} aria-label="Passer en premier" onClick={() => move.mutate({ id: item.id, action: 'first' })}><ArrowUpToLine size={19} /></button>
                      <button className="soir-icon" disabled={item.id.startsWith('tmp-')} aria-label="Retirer" onClick={() => remove.mutate(item.id)}><X size={20} /></button>
                    </span>
                  )))}
                </section>
              );
            })}
            {evenings.length === 0 && <p className="py-4 text-[16px] text-[var(--text-secondary)]">La file est vide. « En vrac » la remplit pour la semaine.</p>}
            {waiting.length > 1 && <button className="soir-big mt-4 w-full" disabled={clear.isPending} onClick={empty}>Vider la file</button>}
          </div>
        )}

        {tab === 'online' && (
          <div className="space-y-4">
            {[...days].map(([day, items]) => (
              <section key={day}>
                <h3 className="flex justify-between gap-2 text-[17px] font-bold"><span className="first-letter:uppercase">{day}</span><span className="text-[15px] font-normal text-[var(--text-secondary)]">{cartes(items.length)}, {valueOf(items)}</span></h3>
                {items.map((item) => row(item, item.vinted_url && <a className="soir-icon" href={item.vinted_url} target="_blank" rel="noopener noreferrer" aria-label="Ouvrir sur Vinted"><ExternalLink size={18} /></a>))}
              </section>
            ))}
            {days.size === 0 && <p className="py-4 text-[16px] text-[var(--text-secondary)]">Aucune annonce partie pour l’instant.</p>}
          </div>
        )}
      </div>
    </Modal>
  );
}

/* ── Une carte : prix et annonce exacte ───────────────────── */

const readPrice = (v: string) => { const n = Number(v.replace(/[€\s]/g, '').replace(',', '.')); return n > 0 && n <= 100000 ? Math.round(n * 100) / 100 : null; };

function DetailSheet({ card, item, onToggle, onClose }: { card: SoirCard; item?: AutoItem; onToggle: () => void; onClose: () => void }) {
  const save = useSaveCard();
  const [text, setText] = useState(String(card.price ?? '').replace('.', ','));
  const price = readPrice(text);
  const changed = price !== null && price !== card.price;
  const step = (d: number) => setText(String(Math.max(1, (price ?? 0) + d)).replace('.', ','));
  const locked = !card.publishable || (item && item.status !== 'queued');

  async function finish() {
    if (changed) {
      try { await save.mutateAsync({ id: card.id, price: price!, vinted_price: price! }); } catch { return; }
      if (item) toast.success(`Prix changé : ${euro.format(price!)}`);
    }
    if (!item) onToggle();
    onClose();
  }

  return (
    <Modal
      onClose={onClose} title={card.player ?? 'Carte'} subtitle={metaOf(card)}
      footer={locked ? undefined : (
        <div className="flex w-full gap-2">
          {item && <button className="soir-big" onClick={() => { onToggle(); onClose(); }}>Retirer</button>}
          <button className="soir-big" data-main="true" disabled={price === null || save.isPending || (!!item && !changed)} style={{ opacity: price === null || (item && !changed) ? 0.45 : 1 }} onClick={finish}>
            {save.isPending ? 'Enregistrement…' : item ? 'Changer le prix' : `Ajouter à ${price === null ? '…' : euro.format(price)}`}
          </button>
        </div>
      )}
    >
      <div className="space-y-5 text-[var(--text-primary)]">
        <div className="grid grid-cols-2 gap-2.5">
          {[card.front, card.back].map((url, i) => url && <img key={i} src={cdnImg(url)} alt={i ? 'Verso' : 'Recto'} className="aspect-[3/4] w-full rounded-xl object-cover" />)}
        </div>
        {!locked && (
          <div className="flex items-center gap-2">
            <button className="soir-icon !h-[52px] !w-[60px] bg-[var(--bg-elevated)]" aria-label="Baisser d’un euro" onClick={() => step(-1)}><Minus size={20} /></button>
            <label className="relative flex-1">
              <span className="sr-only">Prix en euros</span>
              <input className="soir-field !h-[52px] w-full text-center !text-[22px] font-bold" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.target.select()} aria-invalid={price === null} />
              <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-[18px] text-[var(--text-secondary)]">€</span>
            </label>
            <button className="soir-icon !h-[52px] !w-[60px] bg-[var(--bg-elevated)]" aria-label="Monter d’un euro" onClick={() => step(1)}><Plus size={20} /></button>
          </div>
        )}
        <div className="space-y-2">
          <p className="text-[17px] font-semibold leading-snug">{card.title}</p>
          <p className="whitespace-pre-line text-[15px] leading-relaxed text-[var(--text-secondary)]">{card.description}</p>
          <p className="text-[15px] text-[var(--text-secondary)]">État : Très bon état</p>
        </div>
        <a className="soir-big flex w-full items-center justify-center" href={soldUrl(card.year, card.set_name, card.player, card.variant, card.numbered)} target="_blank" rel="noreferrer">Derniers vendus sur eBay</a>
      </div>
    </Modal>
  );
}
