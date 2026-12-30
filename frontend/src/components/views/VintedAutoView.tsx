import { useMemo, useState } from 'react';
import { AlertTriangle, ArrowUpToLine, Check, CheckCircle2, ExternalLink, ImageOff, Loader2, Monitor, Plus, RotateCcw, Search, X } from 'lucide-react';
import type { Card } from '../../types';
import { useCards, useUpdateCard } from '../../hooks/useCards';
import { useAutoSettings, useMoveQueued, useQueueCards, useRemoveQueued, useVintedAuto } from '../../hooks/useVintedAuto';
import { cdnImg } from '../../lib/cdn';
import { errorMessage, promptDialog, toast } from '../../lib/feedback';
import { isPublishable, listingUrl, macOnline, planEvenings, type AutoItem, type AutoQueue } from '../../lib/vintedAuto';
import { vintedText } from '../../lib/vintedDraft';
import { CardDetail } from '../shared/CardDetail';
import { EmptyState, Modal, Notice, Page, PageHeader, Spinner } from '../ui';

const euro = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const priceOf = (card: Card) => card.vinted_price ?? card.price ?? 0;
const plural = (n: number, word = 'carte') => `${n} ${word}${n > 1 ? 's' : ''}`;
const metaOf = (card: Card) => [card.year, card.set_name || card.brand, card.insert_name, card.parallel_name !== 'Base' ? card.parallel_name : null, card.numbered].filter(Boolean).join(', ');
const isToday = (iso: string | null) => !!iso && new Date(iso).toDateString() === new Date().toDateString();

type Tab = 'queue' | 'pick' | 'online';

/** Cartes autorisées à partir sur Vinted le soir, publiées par Scout depuis le Mac. */
export function VintedAutoView() {
  const { data: queue, isLoading, error } = useVintedAuto();
  const { data: cards = [], isLoading: cardsLoading } = useCards();
  const [tab, setTab] = useState<Tab>('queue');
  const [preview, setPreview] = useState<Card | null>(null);
  const [detail, setDetail] = useState<Card | null>(null);

  const byId = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const queuedIds = useMemo(() => new Set(queue?.items.map((i) => i.card_id)), [queue]);
  const available = useMemo(() => cards.filter((c) => c.status === 'a_vendre' && isPublishable(c) && !queuedIds.has(c.id)), [cards, queuedIds]);

  if (isLoading || cardsLoading) return <Spinner label="Chargement de la file…" />;
  if (error || !queue) return <Page width="narrow"><Notice tone="error" icon={AlertTriangle}>La file Vinted n’a pas pu être chargée. Vérifie ta connexion puis recharge la page.</Notice></Page>;

  const tabs: { key: Tab; label: string; count: number }[] = [
    { key: 'queue', label: 'File', count: queue.items.length },
    { key: 'pick', label: 'Choisir', count: available.length },
    { key: 'online', label: 'En ligne', count: queue.published.length },
  ];

  return (
    <Page width="narrow" className="!space-y-4">
      <PageHeader title="Vinted du soir" subtitle={`Les cartes que tu choisis partent à ${queue.settings.start_hour} h, ${queue.settings.daily_max} par jour maximum.`} />
      <div className="ui-segmented w-full" role="tablist">
        {tabs.map((t) => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} data-active={tab === t.key} onClick={() => setTab(t.key)} className="flex-1 !h-10">
            {t.label}<span className="count">{t.count}</span>
          </button>
        ))}
      </div>

      {tab === 'queue' && <QueueTab queue={queue} byId={byId} onPick={() => setTab('pick')} onOpen={setPreview} />}
      {tab === 'pick' && <PickTab cards={available} onOpen={setPreview} onDone={() => setTab('queue')} />}
      {tab === 'online' && <OnlineTab items={queue.published} byId={byId} />}

      {preview && <ListingPreview card={preview} onClose={() => setPreview(null)} onEdit={() => { setDetail(preview); setPreview(null); }} />}
      {detail && <CardDetail card={detail} onClose={() => setDetail(null)} />}
    </Page>
  );
}

/* ── File ─────────────────────────────────────────────────── */

function QueueTab({ queue, byId, onPick, onOpen }: { queue: AutoQueue; byId: Map<string, Card>; onPick: () => void; onOpen: (c: Card) => void }) {
  const remove = useRemoveQueued();
  const move = useMoveQueued();
  const update = useUpdateCard();

  /** L'annonce était bien partie : on la relie à la carte au lieu de la republier. */
  async function confirmOnline(item: AutoItem) {
    const link = await promptDialog({
      title: 'Coller le lien de l’annonce', description: 'Dans Vinted, ouvre l’annonce puis Partager, Copier le lien.', placeholder: 'https://www.vinted.fr/items/…', confirmLabel: 'Relier la carte',
      validate: (v) => (listingUrl(v) ? null : 'Ce n’est pas le lien d’une annonce Vinted.'),
    });
    if (!link) return;
    update.mutate({ id: item.card_id, vinted_url: listingUrl(link), status: 'a_vendre' }, {
      onSuccess: () => { remove.mutate(item.id); toast.success('Carte reliée à son annonce'); },
      onError: (e) => toast.error('Carte non reliée', { description: errorMessage(e) }),
    });
  }

  const evenings = planEvenings(queue);
  const problems = queue.items.filter((i) => i.status === 'check' || i.status === 'failed');
  const later = evenings.filter((e) => e.label !== 'Ce soir');
  const tonight = evenings.find((e) => e.label === 'Ce soir')?.items ?? [];

  return (
    <div className="space-y-4">
      <TonightTray queue={queue} tonight={tonight} byId={byId} onPick={onPick} onOpen={onOpen} />

      {problems.length > 0 && (
        <section className="ui-card divide-y divide-[var(--border)]">
          <h2 className="px-4 py-3 text-sm font-semibold text-[var(--text-primary)]">À vérifier</h2>
          {problems.map((item) => {
            const card = byId.get(item.card_id);
            return (
              <div key={item.id} className="space-y-2.5 px-4 py-3">
                <div className="flex items-center gap-3">
                  <Thumb card={card} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-[var(--text-primary)]">{card?.player ?? 'Carte supprimée'}</p>
                    <p className="text-[13px] leading-snug text-[var(--text-secondary)]">
                      {item.error}{item.status === 'check' ? ' Regarde sur ton profil Vinted avant de la remettre, pour éviter un doublon.' : ' Rien n’a été publié.'}
                    </p>
                  </div>
                </div>
                <div className="flex gap-2">
                  <button className="ui-btn !h-10 flex-1" disabled={move.isPending} onClick={() => move.mutate({ id: item.id, action: 'retry' })}><RotateCcw size={15} /> Remettre en file</button>
                  {item.status === 'check'
                    ? <button className="ui-btn !h-10 flex-1" disabled={update.isPending} onClick={() => confirmOnline(item)}><Check size={15} /> Elle est en ligne</button>
                    : <button className="ui-btn !h-10 flex-1" disabled={remove.isPending} onClick={() => remove.mutate(item.id)}><X size={15} /> Retirer</button>}
                </div>
              </div>
            );
          })}
        </section>
      )}

      {[...(tonight.length ? [{ key: 'tonight', label: 'Ordre de ce soir', items: tonight }] : []), ...later].map((evening) => (
        <section key={evening.key} className="ui-card">
          <h2 className="flex items-baseline justify-between px-4 pb-1 pt-3 text-sm font-semibold text-[var(--text-primary)]">
            <span className="first-letter:uppercase">{evening.label}</span>
            <span className="tabular text-xs font-normal text-[var(--text-muted)]">{plural(evening.items.length)}</span>
          </h2>
          <ul className="pb-1.5">
            {evening.items.map((item) => {
              const card = byId.get(item.card_id);
              return (
                <li key={item.id} className="flex items-center gap-1 pr-2">
                  <button className="flex min-w-0 flex-1 items-center gap-3 py-1.5 pl-4 text-left" onClick={() => card && onOpen(card)}>
                    <Thumb card={card} />
                    <CardText card={card} />
                  </button>
                  <button className="ui-btn ui-btn-ghost !h-11 !w-11 !p-0" disabled={move.isPending || item.id === queue.items.find((i) => i.status === 'queued')?.id} onClick={() => move.mutate({ id: item.id, action: 'first' })} aria-label={`Passer ${card?.player ?? 'la carte'} en premier`} title="Passer en premier"><ArrowUpToLine size={17} /></button>
                  <button className="ui-btn ui-btn-ghost !h-11 !w-11 !p-0" disabled={remove.isPending} onClick={() => remove.mutate(item.id)} aria-label={`Retirer ${card?.player ?? 'la carte'} de la file`} title="Retirer"><X size={17} /></button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** Le plateau du soir : un emplacement par annonce permise aujourd'hui. */
function TonightTray({ queue, tonight, byId, onPick, onOpen }: { queue: AutoQueue; tonight: AutoItem[]; byId: Map<string, Card>; onPick: () => void; onOpen: (c: Card) => void }) {
  const save = useAutoSettings();
  const { settings } = queue;
  const sent = [...queue.published, ...queue.items].filter((i) => ['published', 'publishing', 'check'].includes(i.status) && isToday(i.claimed_at)).reverse();
  const slots = [...sent, ...tonight].slice(0, settings.daily_max);
  const empty = Math.max(0, settings.daily_max - slots.length);
  const online = macOnline(settings.last_seen_at);
  const done = sent.filter((i) => i.status === 'published').length;

  const headline = !settings.enabled ? 'En pause'
    : tonight.length ? `${plural(tonight.length)} ${sent.length ? 'encore à publier' : `dès ${settings.start_hour} h`}`
    : done ? 'C’est tout pour ce soir' : 'Rien de prévu ce soir';

  function toggle() {
    save.mutate({ enabled: !settings.enabled }, {
      onSuccess: (s) => toast.success(s.enabled ? `Publication activée, chaque soir à ${s.start_hour} h` : 'Publication en pause'),
    });
  }

  return (
    <section className="ui-card p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">{headline}</h2>
          {done > 0 && <p className="text-[13px] text-[var(--text-secondary)]">{plural(done)} en ligne aujourd’hui</p>}
        </div>
        <button
          role="switch" aria-checked={settings.enabled} aria-label="Publier automatiquement chaque soir" onClick={toggle} disabled={save.isPending}
          className="flex h-11 shrink-0 items-center"
        >
          <span className={`relative h-8 w-[52px] rounded-full transition-colors ${settings.enabled ? 'bg-[var(--accent-strong)]' : 'bg-[var(--border-strong)]'}`}>
            <span className={`absolute left-1 top-1 h-6 w-6 rounded-full bg-white transition-transform ${settings.enabled ? 'translate-x-5' : ''}`} />
          </span>
        </button>
      </div>

      <div className="mt-3 grid grid-cols-5 gap-2">
        {slots.map((item) => {
          const card = byId.get(item.card_id);
          const state = item.status === 'published' ? <Check size={14} strokeWidth={3} /> : item.status === 'publishing' ? <Loader2 size={14} className="animate-spin" /> : item.status === 'check' ? <AlertTriangle size={13} /> : null;
          return (
            <button key={item.id} onClick={() => card && onOpen(card)} className="relative aspect-[3/4] overflow-hidden rounded-lg bg-[var(--bg-elevated)]" aria-label={card?.player ?? 'Carte'}>
              <CardImage card={card} className={item.status === 'published' ? 'opacity-45' : ''} />
              {state && (
                <span className="absolute bottom-1 right-1 flex h-6 w-6 items-center justify-center rounded-full text-white" style={{ background: item.status === 'published' ? '#15803d' : item.status === 'check' ? '#b45309' : 'var(--accent-strong)' }}>{state}</span>
              )}
            </button>
          );
        })}
        {Array.from({ length: empty }, (_, i) => (
          <button key={`empty-${i}`} onClick={onPick} tabIndex={i ? -1 : 0} aria-hidden={i > 0} className="flex aspect-[3/4] items-center justify-center rounded-lg border border-dashed border-[var(--border-strong)] text-[var(--text-muted)]" aria-label="Choisir des cartes">
            {i === 0 && <Plus size={20} />}
          </button>
        ))}
      </div>

      <div className="mt-3 space-y-3">
        {settings.paused_reason && !settings.enabled && (
          <Notice tone="error" icon={AlertTriangle}>Arrêt de sécurité. {settings.paused_reason} Réactive l’interrupteur quand c’est réglé.</Notice>
        )}
        <p className="flex items-start gap-2 text-[13px] leading-snug text-[var(--text-secondary)]">
          <Monitor size={15} className="mt-0.5 shrink-0" style={{ color: online ? 'var(--green)' : 'var(--red)' }} />
          {online ? 'Le Mac est prêt, Chrome est ouvert.' : `Le Mac ne répond pas. Il doit être allumé avec Chrome ouvert à ${settings.start_hour} h, sinon les cartes attendent.`}
        </p>
        {empty > 0 && settings.enabled && slots.length > 0 && <button onClick={onPick} className="ui-btn !h-11 w-full"><Plus size={16} /> Ajouter des cartes</button>}
        {slots.length === 0 && <button onClick={onPick} className="ui-btn ui-btn-primary !h-11 w-full"><Plus size={16} /> Choisir des cartes</button>}
      </div>
    </section>
  );
}

/* ── Choisir ──────────────────────────────────────────────── */

const SORTS = [
  { key: 'recent', label: 'Récentes' },
  { key: 'high', label: 'Plus chères' },
  { key: 'low', label: 'Moins chères' },
] as const;
const PAGE = 60;

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function PickTab({ cards, onOpen, onDone }: { cards: Card[]; onOpen: (c: Card) => void; onDone: () => void }) {
  const add = useQueueCards();
  const [picked, setPicked] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<(typeof SORTS)[number]['key']>('recent');
  const [limit, setLimit] = useState(PAGE);

  const shown = useMemo(() => {
    const words = fold(search).split(/\s+/).filter(Boolean);
    const list = cards.filter((c) => {
      const text = fold([c.player, c.team, metaOf(c)].filter(Boolean).join(' '));
      return words.every((w) => text.includes(w));
    });
    if (sort === 'recent') return list.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return list.sort((a, b) => (sort === 'high' ? priceOf(b) - priceOf(a) : priceOf(a) - priceOf(b)));
  }, [cards, search, sort]);

  // Une carte vendue ou modifiée entre-temps sort de la sélection.
  const valid = picked.filter((id) => cards.some((c) => c.id === id));
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= 200 ? p : [...p, id]));

  function submit() {
    add.mutate(valid, {
      onSuccess: ({ added, skipped }) => {
        toast.success(`${plural(added)} dans la file`, skipped ? { description: `${plural(skipped)} écartée${skipped > 1 ? 's' : ''} : plus publiable${skipped > 1 ? 's' : ''}.` } : undefined);
        setPicked([]);
        onDone();
      },
    });
  }

  if (cards.length === 0) {
    return <EmptyState icon={CheckCircle2} title="Aucune carte à ajouter" description="Il faut une carte « à vendre » avec une photo et un prix, pas encore sur Vinted." />;
  }
  return (
    <div className="space-y-3">
      <div className="relative">
        <Search size={17} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]" />
        <input value={search} onChange={(e) => { setSearch(e.target.value); setLimit(PAGE); }} type="search" placeholder="Joueur, équipe, set" aria-label="Chercher une carte" className="ui-input !h-11 !pl-10 !text-base" />
      </div>
      <div className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4">
        {SORTS.map((s) => <button key={s.key} className="ui-chip !h-9" data-active={sort === s.key} onClick={() => setSort(s.key)}>{s.label}</button>)}
      </div>
      <ul className="ui-card divide-y divide-[var(--border)] overflow-hidden">
        {shown.slice(0, limit).map((card) => {
          const rank = valid.indexOf(card.id);
          return (
            <li key={card.id} className={`flex items-center ${rank >= 0 ? 'bg-[var(--accent-dim)]' : ''}`}>
              <button className="py-2 pl-3 pr-1.5" onClick={() => onOpen(card)} aria-label={`Voir l’annonce de ${card.player ?? 'cette carte'}`}><Thumb card={card} /></button>
              <button role="checkbox" aria-checked={rank >= 0} onClick={() => toggle(card.id)} className="flex min-h-[68px] min-w-0 flex-1 items-center gap-3 py-2 pl-1.5 pr-3.5 text-left">
                <CardText card={card} />
                <span className={`tabular flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${rank >= 0 ? 'bg-[var(--accent-strong)] text-[var(--on-accent)]' : 'border-2 border-[var(--border-strong)]'}`}>{rank >= 0 ? rank + 1 : ''}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {shown.length === 0 && <p className="py-6 text-center text-[13px] text-[var(--text-muted)]">Aucune carte ne correspond à « {search} ».</p>}
      {shown.length > limit && <button className="ui-btn !h-11 w-full" onClick={() => setLimit((n) => n + PAGE)}>Afficher la suite ({shown.length - limit})</button>}
      {valid.length > 0 && (
        <div className="sticky bottom-3 z-10 flex gap-2 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-popover)] p-2 shadow-[var(--shadow-lg)]">
          <button className="ui-btn !h-12" onClick={() => setPicked([])}>Vider</button>
          <button className="ui-btn ui-btn-primary !h-12 flex-1 !text-[15px]" disabled={add.isPending} onClick={submit}>
            {add.isPending ? <Loader2 size={17} className="animate-spin" /> : <Plus size={17} />} Autoriser {plural(valid.length)}
          </button>
        </div>
      )}
    </div>
  );
}

/* ── En ligne ─────────────────────────────────────────────── */

function OnlineTab({ items, byId }: { items: AutoItem[]; byId: Map<string, Card> }) {
  if (items.length === 0) return <EmptyState icon={CheckCircle2} title="Pas encore d’annonce publiée" description="Les cartes parties automatiquement s’afficheront ici, avec leur lien Vinted." />;
  return (
    <ul className="ui-card divide-y divide-[var(--border)]">
      {items.map((item) => {
        const card = byId.get(item.card_id);
        const when = item.finished_at ? new Date(item.finished_at).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
        return (
          <li key={item.id}>
            <a href={item.vinted_url ?? undefined} target="_blank" rel="noopener noreferrer" className="flex min-h-[68px] items-center gap-3 px-4 py-2">
              <Thumb card={card} />
              <CardText card={card} meta={when} />
              <ExternalLink size={16} className="shrink-0 text-[var(--text-muted)]" />
            </a>
          </li>
        );
      })}
    </ul>
  );
}

/* ── Morceaux partagés ────────────────────────────────────── */

function CardImage({ card, className = '' }: { card?: Card; className?: string }) {
  return card?.image_front_url
    ? <img src={cdnImg(card.image_front_url)} alt="" loading="lazy" decoding="async" className={`h-full w-full object-cover ${className}`} />
    : <span className="flex h-full items-center justify-center text-[var(--text-muted)]"><ImageOff size={16} /></span>;
}

function Thumb({ card }: { card?: Card }) {
  return <span className="block h-[52px] w-[39px] shrink-0 overflow-hidden rounded-md bg-[var(--bg-elevated)]"><CardImage card={card} /></span>;
}

function CardText({ card, meta }: { card?: Card; meta?: string }) {
  return (
    <>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-[var(--text-primary)]">{card?.player ?? 'Carte supprimée'}</span>
        <span className="block truncate text-xs text-[var(--text-muted)]">{meta ?? (card ? metaOf(card) : '')}</span>
      </span>
      {card && <span className="tabular shrink-0 text-sm font-semibold text-[var(--price)]">{euro.format(priceOf(card))}</span>}
    </>
  );
}

/** L'annonce telle qu'elle partira. */
function ListingPreview({ card, onClose, onEdit }: { card: Card; onClose: () => void; onEdit: () => void }) {
  const { title, description } = vintedText(card);
  return (
    <Modal
      onClose={onClose} title="L’annonce Vinted"
      footer={<><button className="ui-btn !h-11 flex-1" onClick={onEdit}>Modifier la carte</button><button className="ui-btn ui-btn-primary !h-11 flex-1" onClick={onClose}>Fermer</button></>}
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-2">
          {[card.image_front_url, card.image_back_url].map((url, i) => url && <img key={i} src={cdnImg(url)} alt={i ? 'Verso' : 'Recto'} className="aspect-[3/4] w-full rounded-lg object-cover" />)}
        </div>
        <div className="flex items-start justify-between gap-3">
          <p className="text-[15px] font-semibold leading-snug text-[var(--text-primary)]">{title}</p>
          <p className="tabular shrink-0 text-[15px] font-semibold text-[var(--price)]">{euro.format(priceOf(card))}</p>
        </div>
        <p className="whitespace-pre-line text-sm leading-relaxed text-[var(--text-secondary)]">{description}</p>
        <p className="text-[13px] text-[var(--text-muted)]">État sur Vinted : Très bon état</p>
      </div>
    </Modal>
  );
}
