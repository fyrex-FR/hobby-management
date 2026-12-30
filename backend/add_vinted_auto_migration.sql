-- Publication Vinted du soir : file des cartes autorisées et réglages.
-- Migration additive : rien d'existant n'est modifié.
create table if not exists vinted_auto_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default false,
  daily_max int not null default 10 check (daily_max between 1 and 10),
  start_hour int not null default 19 check (start_hour between 8 and 21),
  paused_reason text,
  last_seen_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists vinted_auto_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  card_id uuid not null references cards(id) on delete cascade,
  -- queued : autorisée, publishing : en cours sur le Mac, published : en ligne,
  -- check : clic envoyé mais annonce non retrouvée (jamais relancée seule), failed : rien de publié
  status text not null default 'queued' check (status in ('queued', 'publishing', 'published', 'check', 'failed')),
  position double precision not null default extract(epoch from clock_timestamp()),
  vinted_url text,
  error text,
  claimed_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists vinted_auto_items_active_card_idx
  on vinted_auto_items(card_id) where status in ('queued', 'publishing', 'check', 'failed');
create index if not exists vinted_auto_items_user_idx on vinted_auto_items(user_id, status, position);

-- Aucune policy : seul le serveur (clé service) lit et écrit ces tables.
alter table vinted_auto_settings enable row level security;
alter table vinted_auto_items enable row level security;

-- Donne la prochaine carte à publier, ou la raison de ne rien publier.
-- Le verrou sur les réglages garantit une seule carte à la fois et le plafond du jour.
create or replace function vinted_auto_claim(p_user_id uuid, p_now timestamptz default now())
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  cfg vinted_auto_settings;
  item vinted_auto_items;
  card cards;
  local_now timestamp := p_now at time zone 'Europe/Paris';
  day_start timestamptz := date_trunc('day', p_now at time zone 'Europe/Paris') at time zone 'Europe/Paris';
  done_today int;
  max_today int;
begin
  insert into vinted_auto_settings(user_id) values (p_user_id) on conflict do nothing;
  select * into cfg from vinted_auto_settings where user_id = p_user_id for update;
  update vinted_auto_settings set last_seen_at = p_now where user_id = p_user_id;

  -- Carte restée « en cours » (Mac éteint, onglet fermé) : on ne la republie jamais à l'aveugle.
  select * into item from vinted_auto_items where user_id = p_user_id and status = 'publishing' limit 1;
  if found then
    select * into card from cards where id = item.card_id;
    if card.vinted_url is not null then
      update vinted_auto_items set status = 'published', vinted_url = card.vinted_url, finished_at = p_now where id = item.id;
    elsif item.claimed_at > p_now - interval '10 minutes' then
      return jsonb_build_object('state', 'busy');
    else
      update vinted_auto_items set status = 'check', finished_at = p_now,
        error = 'Le Mac s''est arrêté pendant la publication.' where id = item.id;
      update vinted_auto_settings set enabled = false, updated_at = p_now,
        paused_reason = 'Une carte est restée en cours de publication. Vérifie sur Vinted si elle est en ligne.' where user_id = p_user_id;
      return jsonb_build_object('state', 'off');
    end if;
  end if;

  if not cfg.enabled then return jsonb_build_object('state', 'off'); end if;
  if extract(hour from local_now) < cfg.start_hour or extract(hour from local_now) >= 23 then
    return jsonb_build_object('state', 'wait');
  end if;

  select count(*) into done_today from vinted_auto_items
    where user_id = p_user_id and status in ('publishing', 'published', 'check') and claimed_at >= day_start;
  -- Premier soir : une seule carte. Le plafond normal s'applique dès le lendemain d'une première réussite.
  max_today := case when exists (select 1 from vinted_auto_items
    where user_id = p_user_id and status = 'published' and claimed_at < day_start) then cfg.daily_max else 1 end;
  if done_today >= max_today then return jsonb_build_object('state', 'limit'); end if;

  -- Trois minutes entre deux annonces.
  if exists (select 1 from vinted_auto_items where user_id = p_user_id and claimed_at > p_now - interval '3 minutes') then
    return jsonb_build_object('state', 'spacing');
  end if;

  loop
    select * into item from vinted_auto_items
      where user_id = p_user_id and status = 'queued' order by position, created_at limit 1;
    if not found then return jsonb_build_object('state', 'empty'); end if;
    select * into card from cards where id = item.card_id and user_id = p_user_id;
    -- Vendue, réservée ou déjà en ligne depuis : normal pour une file de plusieurs soirs, on saute.
    if card.id is null or card.vinted_url is not null or card.status not in ('collection', 'a_vendre') then
      delete from vinted_auto_items where id = item.id;
    elsif card.image_front_url is null or coalesce(card.vinted_price, card.price, 0) <= 0 then
      update vinted_auto_items set status = 'failed', finished_at = p_now,
        error = 'Il manque la photo ou le prix.' where id = item.id;
    else
      update vinted_auto_items set status = 'publishing', claimed_at = p_now, error = null where id = item.id;
      return jsonb_build_object('state', 'job', 'item_id', item.id, 'card_id', item.card_id);
    end if;
  end loop;
end;
$$;

revoke all on function vinted_auto_claim(uuid, timestamptz) from public, anon, authenticated;
grant execute on function vinted_auto_claim(uuid, timestamptz) to service_role;
