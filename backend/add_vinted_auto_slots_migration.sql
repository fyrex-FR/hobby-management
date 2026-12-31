-- Plusieurs créneaux par jour : [{"hour": 14, "count": 5}, …]. Vide = un seul départ à start_hour.
alter table vinted_auto_settings add column if not exists slots jsonb;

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
  -- Créneaux : seules les annonces des créneaux déjà commencés sont ouvertes (un créneau manqué se rattrape).
  if cfg.slots is not null then
    max_today := least(max_today, (select coalesce(sum((s->>'count')::int), 0)::int from jsonb_array_elements(cfg.slots) s
      where (s->>'hour')::int <= extract(hour from local_now)));
  end if;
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
