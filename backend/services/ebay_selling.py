"""Préparation d'une annonce eBay : business policies du vendeur connecté,
catégorie suggérée, titre généré — sans rien publier (voir routers/ebay_selling.py).

Toute requête vers les Sell APIs (Account, Taxonomy) utilise le token
utilisateur (get_valid_access_token), jamais le token client-credentials de
ebay_service.py qui ne porte que des scopes publics.
"""

import asyncio
import html
import logging
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Optional

import httpx

from .ebay_oauth import SELL_MARKETPLACE_ID

SUPABASE_URL = os.environ.get("SUPABASE_URL", "")
SUPABASE_SERVICE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
logger = logging.getLogger("ebay_selling")

ACCOUNT_API = "https://api.ebay.com/sell/account/v1"
TAXONOMY_API = "https://api.ebay.com/commerce/taxonomy/v1"
INVENTORY_API = "https://api.ebay.com/sell/inventory/v1"
FULFILLMENT_API = "https://api.ebay.com/sell/fulfillment/v1"

TITLE_MAX_LEN = 80
SELL_CONTENT_LANGUAGE = "fr-FR"
SPORTS_CARD_SINGLE_CATEGORY_ID = "261328"

# Pour la catégorie eBay FR "JCC : cartes à l'unité" (183454), l'état
# générique USED_EXCELLENT est converti en conditionId 3000 puis rejeté au
# publish. Les cartes non gradées doivent utiliser conditionId 4000 et le
# descriptor obligatoire "État de la carte".
DEFAULT_CONDITION = "USED_VERY_GOOD"
DEFAULT_CONDITION_DESCRIPTORS = [
    {
        "name": "40001",
        "values": ["400010"],  # Near Mint or Better
    },
]


class EbayApiError(Exception):
    """Erreur eBay avec le corps de réponse brut, pour un diagnostic exact
    sans avoir besoin d'accès réseau à eBay pour la reproduire."""

    def __init__(self, step: str, status_code: int, body: str):
        self.step = step
        self.status_code = status_code
        self.body = body[:800]
        super().__init__(f"{step} (HTTP {status_code}): {self.body}")


def _is_retryable_inventory_error(resp: httpx.Response) -> bool:
    if resp.status_code in (429, 500, 502, 503, 504):
        return True
    return False


async def _put_inventory_item_with_retry(
    client: httpx.AsyncClient,
    access_token: str,
    sku: str,
    payload: dict,
) -> httpx.Response:
    """eBay Inventory API sometimes returns transient 25001/500 errors for
    a valid inventory item. A short retry avoids surfacing a fake setup issue
    to the seller while keeping real validation errors immediate."""
    last_resp: httpx.Response | None = None
    for attempt in range(3):
        resp = await client.put(
            f"{INVENTORY_API}/inventory_item/{sku}",
            headers=_sell_headers(access_token),
            json=payload,
        )
        if resp.status_code in (200, 201, 204) or not _is_retryable_inventory_error(resp):
            return resp
        last_resp = resp
        logger.warning(
            "eBay inventory item retry %s/2 for sku %s after HTTP %s: %s",
            attempt + 1,
            sku,
            resp.status_code,
            resp.text[:300],
        )
        await asyncio.sleep(0.75 * (attempt + 1))
    return last_resp or resp

# Cache en mémoire du category tree id par marketplace (ne change pas).
_category_tree_cache: dict[str, str] = {}


def _supabase_headers() -> dict:
    return {
        "apikey": SUPABASE_SERVICE_KEY,
        "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}",
        "Content-Type": "application/json",
    }


def _sell_headers(access_token: str) -> dict:
    return {
        "Authorization": f"Bearer {access_token}",
        "X-EBAY-C-MARKETPLACE-ID": SELL_MARKETPLACE_ID,
        "Content-Language": SELL_CONTENT_LANGUAGE,
        "Content-Type": "application/json",
    }


async def get_card(card_id: str, user_id: str) -> Optional[dict]:
    """Charge une carte en vérifiant qu'elle appartient à l'utilisateur."""
    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.get(
            f"{SUPABASE_URL}/rest/v1/cards",
            headers=_supabase_headers(),
            params={"id": f"eq.{card_id}", "user_id": f"eq.{user_id}", "select": "*"},
        )
    if resp.status_code != 200:
        return None
    rows = resp.json()
    return rows[0] if rows else None


async def _get_policies(
    client: httpx.AsyncClient,
    access_token: str,
    path: str,
    list_key: str,
    id_key: str,
) -> list[dict]:
    try:
        resp = await client.get(
            f"{ACCOUNT_API}/{path}",
            headers=_sell_headers(access_token),
            params={"marketplace_id": SELL_MARKETPLACE_ID},
        )
        if resp.status_code != 200:
            return []
        items = resp.json().get(list_key, [])
        return [
            {
                "id": item[id_key],
                "name": item.get("name") or item[id_key],
            }
            for item in items
            if item.get(id_key)
        ]
    except Exception:
        return []


async def get_business_policies(access_token: str) -> dict:
    """Récupère les 3 policies (paiement/retour/livraison) du vendeur pour
    EBAY_FR, en parallèle (plutôt qu'en séquence : 3 allers-retours eBay
    l'un après l'autre peuvent suffire à dépasser le délai que tolère un
    proxy devant l'app). Renvoie leurs IDs si présentes, None sinon par
    catégorie, les listes disponibles, plus un booléen global `configured`."""
    endpoints = {
        "payment": ("payment_policy", "paymentPolicies", "paymentPolicyId"),
        "return": ("return_policy", "returnPolicies", "returnPolicyId"),
        "fulfillment": ("fulfillment_policy", "fulfillmentPolicies", "fulfillmentPolicyId"),
    }
    async with httpx.AsyncClient(timeout=15) as client:
        keys = list(endpoints.keys())
        lists = await asyncio.gather(*(
            _get_policies(client, access_token, *endpoints[k]) for k in keys
        ))
    options = dict(zip(keys, lists))
    result = {key: (values[0]["id"] if values else None) for key, values in options.items()}

    return {
        **result,
        "options": options,
        "configured": all(result.get(k) for k in endpoints),
    }


async def _get_category_tree_id(access_token: str) -> Optional[str]:
    if SELL_MARKETPLACE_ID in _category_tree_cache:
        return _category_tree_cache[SELL_MARKETPLACE_ID]
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(
                f"{TAXONOMY_API}/get_default_category_tree_id",
                headers=_sell_headers(access_token),
                params={"marketplace_id": SELL_MARKETPLACE_ID},
            )
        if resp.status_code != 200:
            return None
        tree_id = resp.json().get("categoryTreeId")
        if tree_id:
            _category_tree_cache[SELL_MARKETPLACE_ID] = tree_id
        return tree_id
    except Exception:
        return None


async def suggest_category(access_token: str, query: str) -> Optional[dict]:
    """Suggère une catégorie eBay (id + nom) pour une carte.

    L'app ne gère que des cartes de sport à l'unité : on vise la catégorie
    « cartes à l'unité » (SPORTS_CARD_SINGLE_CATEGORY_ID), la seule pour
    laquelle notre code d'état (conditionId 4000 + descriptors, cf.
    DEFAULT_CONDITION) est valide. On ne se rabat JAMAIS sur la première
    suggestion venue : eBay renvoie parfois une catégorie générique
    (« Autres ») qui rejette ensuite notre état au publish (erreur 25021). Si
    on ne retrouve pas la catégorie carte dans les suggestions, on force donc
    la catégorie carte de sport connue plutôt qu'une catégorie inadaptée."""
    fallback = {"id": SPORTS_CARD_SINGLE_CATEGORY_ID, "name": "Cartes de sport"}
    if not query.strip():
        return fallback
    tree_id = await _get_category_tree_id(access_token)
    if not tree_id:
        return fallback
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            # On balaie les DEUX variantes de requête à la recherche de la
            # catégorie carte de sport avant tout repli (l'ancienne version
            # renvoyait dès la 1re requête, ratant parfois la bonne catégorie).
            for category_query in (f"sports trading card basketball {query}", query):
                resp = await client.get(
                    f"{TAXONOMY_API}/category_tree/{tree_id}/get_category_suggestions",
                    headers=_sell_headers(access_token),
                    params={"q": category_query},
                )
                if resp.status_code != 200:
                    continue
                for suggestion in resp.json().get("categorySuggestions", []):
                    cat = suggestion.get("category", {})
                    if cat.get("categoryId") == SPORTS_CARD_SINGLE_CATEGORY_ID:
                        return {"id": cat.get("categoryId"), "name": cat.get("categoryName")}
        return fallback
    except Exception:
        return fallback


def _truncate_title(text: str, max_len: int = TITLE_MAX_LEN) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) <= max_len:
        return text
    cut = text[:max_len].rsplit(" ", 1)[0]
    return cut if cut else text[:max_len]


def build_listing_title(card: dict) -> str:
    """Titre d'annonce ≤ 80 caractères à partir des attributs de la carte."""
    grading = ""
    if card.get("grading_company") and card.get("grading_grade"):
        grading = f"{card['grading_company']} {card['grading_grade']}"

    card_number = card.get("card_number")
    if card_number and not str(card_number).strip().startswith("#"):
        card_number = f"#{card_number}"

    parts = [
        card.get("year"),
        card.get("brand") or card.get("set_name"),
        card.get("set_name") if card.get("brand") and card.get("set_name") != card.get("brand") else None,
        card.get("player"),
        card.get("insert_name"),
        card.get("parallel_name") if card.get("parallel_name") and card.get("parallel_name") != "Base" else None,
        card_number,
        card.get("numbered"),
        "RC" if card.get("is_rookie") else None,
        grading or None,
    ]
    title = " ".join(str(p) for p in parts if p)
    return _truncate_title(title)


async def build_preview(card: dict, access_token: str) -> dict:
    title = build_listing_title(card)
    policies, category = await asyncio.gather(
        get_business_policies(access_token),
        suggest_category(access_token, title),
    )
    return {
        "connected": True,
        "title": title,
        "description": build_listing_description_text(card, title),
        "category": category,
        "policies": policies,
        "price": card.get("ebay_price") or card.get("price"),
        "marketplace_id": SELL_MARKETPLACE_ID,
    }


async def update_card_fields(card_id: str, user_id: str, fields: dict) -> None:
    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.patch(
            f"{SUPABASE_URL}/rest/v1/cards",
            headers=_supabase_headers(),
            params={"id": f"eq.{card_id}", "user_id": f"eq.{user_id}"},
            json=fields,
        )
    if resp.status_code not in (200, 204):
        raise RuntimeError(f"Supabase update cards {resp.status_code}: {resp.text[:300]}")


async def _fetch_recent_orders(access_token: str, days: int = 90) -> list[dict]:
    """Commandes du vendeur créées dans les `days` derniers jours via la
    Fulfillment API (paginé). Une commande = une vente : chaque lineItem porte
    le `sku` (= `card.id` pour les annonces publiées par l'app)."""
    since = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    orders: list[dict] = []
    offset = 0
    async with httpx.AsyncClient(timeout=20) as client:
        while True:
            resp = await client.get(
                f"{FULFILLMENT_API}/order",
                headers=_sell_headers(access_token),
                params={"filter": f"creationdate:[{since}..]", "limit": 200, "offset": offset},
            )
            if resp.status_code != 200:
                raise EbayApiError("Récupération des commandes eBay", resp.status_code, resp.text)
            data = resp.json()
            batch = data.get("orders") or []
            orders.extend(batch)
            offset += len(batch)
            total = data.get("total") or 0
            if not batch or offset >= total:
                break
    return orders


def _line_item_price(line_item: dict) -> Optional[float]:
    for key in ("total", "lineItemCost"):
        value = (line_item.get(key) or {}).get("value")
        try:
            return float(value)
        except (TypeError, ValueError):
            continue
    return None


def _card_quantity(card: dict) -> int:
    """Nombre d'exemplaires de la carte (>= 1)."""
    try:
        return max(1, int(card.get("quantity") or 1))
    except (TypeError, ValueError):
        return 1


async def _record_processed_sale(
    user_id: str, order_id: str, line_item_id: str, sku: Optional[str],
    quantity: Optional[int], unit_price: Optional[float],
) -> bool:
    """Marque une ligne de commande eBay comme traitée (idempotence du sync).
    Renvoie True si c'est une nouvelle ligne (à appliquer), False si elle avait
    déjà été traitée (grâce à la clé primaire user_id+order_id+line_item_id)."""
    body = {
        "user_id": user_id,
        "order_id": order_id,
        "line_item_id": line_item_id,
        "sku": sku,
        "quantity": quantity,
        "unit_price": unit_price,
    }
    async with httpx.AsyncClient(timeout=10) as client:
        resp = await client.post(
            f"{SUPABASE_URL}/rest/v1/ebay_processed_sales",
            headers={**_supabase_headers(), "Prefer": "resolution=ignore-duplicates,return=representation"},
            json=body,
        )
    if resp.status_code not in (200, 201):
        raise RuntimeError(f"Supabase insert ebay_processed_sales {resp.status_code}: {resp.text[:300]}")
    try:
        return bool(resp.json())
    except ValueError:
        return False


async def _delete_processed_sale(user_id: str, order_id: str, line_item_id: str) -> None:
    """Annule la marque « traitée » (best-effort) si l'application de la vente a
    échoué, pour qu'un prochain sync réessaie."""
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            await client.delete(
                f"{SUPABASE_URL}/rest/v1/ebay_processed_sales",
                headers=_supabase_headers(),
                params={
                    "user_id": f"eq.{user_id}",
                    "order_id": f"eq.{order_id}",
                    "line_item_id": f"eq.{line_item_id}",
                },
            )
    except Exception:
        logger.warning("Rollback ebay_processed_sales échoué pour %s/%s", order_id, line_item_id)


async def sync_sold_cards(access_token: str, user_id: str) -> dict:
    """Marque en `vendu` les cartes dont le sku correspond à une commande eBay
    récente, en enregistrant le prix réel de vente et la date. Idempotent : une
    carte déjà `vendu` est ignorée. Ne touche que les cartes de l'utilisateur
    (sku = card.id) — les ventes d'annonces non issues de l'app sont ignorées
    faute de sku connu."""
    orders = await _fetch_recent_orders(access_token)
    synced = 0
    details: list[dict] = []

    for order in orders:
        # Ignore les commandes annulées (remboursées / non abouties).
        cancel_state = (order.get("cancelStatus") or {}).get("cancelState")
        if cancel_state and cancel_state != "NONE_REQUESTED":
            continue
        order_id = order.get("orderId")
        creation = order.get("creationDate")
        for line_item in order.get("lineItems") or []:
            sku = line_item.get("sku")
            line_item_id = line_item.get("lineItemId")
            if not sku or not line_item_id or not order_id:
                continue
            try:
                sold_qty = max(1, int(line_item.get("quantity") or 1))
            except (TypeError, ValueError):
                sold_qty = 1
            price = _line_item_price(line_item)

            # Idempotence : ne traiter chaque ligne de commande qu'une fois
            # (le sync est déclenché manuellement et re-cliquable).
            is_new = await _record_processed_sale(user_id, order_id, line_item_id, sku, sold_qty, price)
            if not is_new:
                continue

            card = await get_card(sku, user_id)
            if not card:
                # Vente d'une annonce non issue de l'app : rien à ajuster, on
                # garde la ligne comme traitée pour ne plus la re-vérifier.
                continue

            try:
                remaining = _card_quantity(card) - sold_qty
                if remaining > 0:
                    # Il reste des exemplaires : on décrémente le stock, la carte
                    # reste à vendre.
                    fields: dict = {"quantity": remaining, "status": "a_vendre"}
                else:
                    fields = {"quantity": 0, "status": "vendu", "sold_channel": "ebay"}
                    if price is not None:
                        fields["ebay_sold_price"] = fields["sold_price"] = price
                    if creation:
                        fields["ebay_sold_at"] = fields["sold_at"] = creation
                await update_card_fields(sku, user_id, fields)
            except Exception:
                # Rollback de la marque « traitée » pour réessayer au prochain sync.
                await _delete_processed_sale(user_id, order_id, line_item_id)
                raise

            synced += 1
            details.append({
                "card_id": sku,
                "player": card.get("player"),
                "price": price,
                "sold_qty": sold_qty,
                "remaining": max(remaining, 0),
            })

    return {"synced": synced, "orders": len(orders), "details": details}


def _html_description_from_text(text: str) -> str:
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text.strip()) if p.strip()]
    html_parts: list[str] = []
    for paragraph in paragraphs:
        lines = [line.strip() for line in paragraph.splitlines() if line.strip()]
        if lines and all(line.startswith(("- ", "* ", "• ")) for line in lines):
            html_parts.append("<ul>")
            for line in lines:
                html_parts.append(f"<li>{html.escape(line[2:].strip())}</li>")
            html_parts.append("</ul>")
        else:
            html_parts.append("<p>" + "<br>".join(html.escape(line) for line in lines) + "</p>")
    return "\n".join(html_parts)


def build_listing_description_text(card: dict, title: str) -> str:
    brand = str(card.get("brand") or "").strip()
    set_value = str(card.get("set_name") or "").strip()
    if brand and set_value and brand.lower() not in set_value.lower():
        set_name = f"{brand} {set_value}"
    else:
        set_name = set_value or brand
    player = card.get("player") or "the featured player"
    card_type = card.get("card_type")
    is_auto = card_type in ("auto", "auto_patch")
    is_patch = card_type in ("patch", "auto_patch")

    intro_bits = [f"Up for sale: a {player}"]
    if card.get("is_rookie"):
        intro_bits.append("rookie")
    intro_bits.append("card")
    if set_name:
        intro_bits.append(f"from the {set_name} set")
    if card.get("insert_name"):
        intro_bits.append(f"{card['insert_name']} insert")
    intro = " ".join(intro_bits).replace(" set Prospects", " set, Prospects")
    if not intro.endswith("."):
        intro += "."

    details: list[tuple[str, str]] = []
    edition_parts = [
        card.get("parallel_name") if card.get("parallel_name") and card.get("parallel_name") != "Base" else None,
        f"numbered {card['numbered']}" if card.get("numbered") else None,
        f"card #{card['card_number']}" if card.get("card_number") else None,
    ]
    edition = ", ".join(str(p) for p in edition_parts if p)
    if edition:
        details.append(("Edition", edition))
    if is_auto:
        details.append(("Autograph", "sticker/on-card autograph; authenticity shown in photos or guaranteed by the manufacturer when applicable"))
    if is_patch:
        details.append(("Memorabilia", "patch/relic card; please check photos for the exact piece and condition"))
    condition = card.get("condition_notes") or "stored in a hard case/toploader since opening, never handled bare-handed"
    details.append(("Condition", condition))
    if card.get("grading_company") and card.get("grading_grade"):
        grading = f"{card['grading_company']} {card['grading_grade']}"
        if card.get("grading_cert"):
            grading += f", cert. {card['grading_cert']}"
        details.append(("Grading", grading))
    details.append(("Shipping", "shipped in a protective sleeve/case with reinforced packaging, fast and careful handling"))

    body = [title, "", intro, ""]
    body.extend(f"- {label}: {value}" for label, value in details)
    body.extend([
        "",
        "Great pickup for collectors. Please zoom in on the photos to check condition before bidding/buying. Any questions, feel free to message me first.",
    ])
    return "\n".join(body)


def build_listing_description(card: dict, title: str, description: Optional[str] = None) -> str:
    text = description.strip() if description and description.strip() else build_listing_description_text(card, title)
    return _html_description_from_text(text)


EBAY_SPORTS = {
    "Basket": ("Basket-ball", "National Basketball Association (NBA)"),
    "Foot": ("Football", None),
    "Baseball": ("Baseball", "Major League Baseball (MLB)"),
    "Football US": ("Football américain", "National Football League (NFL)"),
    "Hockey": ("Hockey sur glace", "National Hockey League (NHL)"),
    "WNBA": ("Basket-ball", "Women's National Basketball Association (WNBA)"),
}


def build_aspects(card: dict) -> dict:
    """Item specifics standards pour des cartes de sport. Les valeurs qui ne
    correspondent à aucune liste attendue par eBay pour la catégorie sont
    généralement ignorées plutôt que de faire échouer l'appel."""
    aspects: dict[str, list[str]] = {}

    def add(name: str, value):
        if value:
            aspects[name] = [str(value)]

    sport, league = EBAY_SPORTS.get(card.get("sport") or "Basket", ("Autre", None))
    add("Sport", sport)
    add("Type", "Carte à collectionner sportive")
    add("Ligue", league)
    add("Équipe", card.get("team"))
    add("Joueur ou athlète", card.get("player"))
    add("Saison", card.get("year"))
    add("Fabricant", card.get("brand"))
    add("Numéro de carte", card.get("card_number"))
    if card.get("parallel_name") and card.get("parallel_name") != "Base":
        add("Parallèle ou variété", card.get("parallel_name"))

    add("Player/Athlete", card.get("player"))
    add("Season", card.get("year"))
    add("Manufacturer", card.get("brand"))
    add("Set", card.get("set_name"))
    if card.get("parallel_name") and card.get("parallel_name") != "Base":
        add("Parallel/Variety", card.get("parallel_name"))
    add("Card Number", card.get("card_number"))
    if card.get("card_type") in ("auto", "auto_patch"):
        add("Autographed", "Yes")
    if card.get("grading_company"):
        add("Professional Grader", card.get("grading_company"))
        add("Grade", card.get("grading_grade"))
        add("Certification Number", card.get("grading_cert"))
    return aspects


async def _find_existing_offer_id(access_token: str, sku: str) -> Optional[str]:
    """Un offer existe déjà pour ce sku+marketplace (publish déjà tenté) ?
    Rend l'endpoint de publication rejouable sans dupliquer les offres."""
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(
                f"{INVENTORY_API}/offer",
                headers=_sell_headers(access_token),
                params={"sku": sku, "marketplace_id": SELL_MARKETPLACE_ID},
            )
        if resp.status_code != 200:
            return None
        offers = resp.json().get("offers", [])
        return offers[0]["offerId"] if offers else None
    except Exception:
        return None


async def _get_offer(client: httpx.AsyncClient, access_token: str, offer_id: str) -> Optional[dict]:
    resp = await client.get(f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token))
    if resp.status_code != 200:
        return None
    return resp.json()


async def get_inventory_location_key(access_token: str) -> Optional[str]:
    locations = await list_inventory_locations(access_token)
    if not locations:
        return None
    enabled = [loc for loc in locations if loc.get("merchantLocationStatus") == "ENABLED"]
    location = (enabled or locations)[0]
    return location.get("merchantLocationKey")


async def list_inventory_locations(access_token: str) -> list[dict]:
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(f"{INVENTORY_API}/location", headers=_sell_headers(access_token))
        if resp.status_code != 200:
            return []
        locations = resp.json().get("locations", [])
        return sorted(locations, key=lambda loc: loc.get("merchantLocationStatus") != "ENABLED")
    except Exception:
        return []


def _location_key(country: str, postal_code: str) -> str:
    normalized = re.sub(r"[^a-z0-9-]+", "-", f"cardvaults-{country}-{postal_code}".lower()).strip("-")
    return normalized[:50] or "cardvaults-default"


async def create_inventory_location(
    access_token: str,
    postal_code: str,
    city: str,
    country: str = "FR",
    name: str = "CardVaults",
) -> dict:
    country = (country or "FR").strip().upper()
    postal_code = postal_code.strip()
    city = city.strip()
    if not postal_code or not city:
        raise EbayApiError("Lieu d'expédition eBay", 400, "Ville et code postal sont requis.")

    merchant_location_key = _location_key(country, postal_code)
    body = {
        "name": name.strip() or "CardVaults",
        "location": {
            "address": {
                "city": city,
                "postalCode": postal_code,
                "country": country,
            },
        },
    }
    async with httpx.AsyncClient(timeout=15) as client:
        resp = await client.post(
            f"{INVENTORY_API}/location/{merchant_location_key}",
            headers=_sell_headers(access_token),
            json=body,
        )
        if resp.status_code == 400 and "merchantLocationKey already exists" in resp.text:
            existing = await client.get(
                f"{INVENTORY_API}/location/{merchant_location_key}",
                headers=_sell_headers(access_token),
            )
            if existing.status_code == 200:
                return existing.json()
    if resp.status_code not in (200, 201, 204):
        raise EbayApiError("Création du lieu d'expédition eBay", resp.status_code, resp.text)
    return {
        "merchantLocationKey": merchant_location_key,
        "name": body["name"],
        "city": city,
        "postalCode": postal_code,
        "country": country,
        "merchantLocationStatus": "ENABLED",
    }


def match_shipping_rule(shipping_rules: Optional[list], price: float) -> Optional[str]:
    """Renvoie le fulfillment_policy_id de la 1re tranche dont le seuil couvre
    `price` (tranches `{max_price, fulfillment_policy_id}` triées par seuil
    croissant, la tranche `max_price: null` couvrant tout le reste), ou None si
    aucune règle ne s'applique. Pendant de `matchShippingRule` côté frontend."""
    if not shipping_rules or not price or price <= 0:
        return None
    capped = sorted(
        (r for r in shipping_rules if r.get("max_price") is not None),
        key=lambda r: r["max_price"],
    )
    for rule in capped:
        if price <= rule["max_price"]:
            return rule.get("fulfillment_policy_id") or None
    open_ended = next((r for r in shipping_rules if r.get("max_price") is None), None)
    return (open_ended or {}).get("fulfillment_policy_id") or None


async def publish_card(
    card: dict,
    access_token: str,
    title: str,
    price: float,
    category_id: str,
    policies: dict,
    description: Optional[str] = None,
    *,
    allow_offers: bool = False,
    minimum_offer_price: Optional[float] = None,
    extra_image_url: Optional[str] = None,
) -> dict:
    """Enchaîne inventory_item -> offer (créée ou réutilisée) -> publish.
    Lève EbayApiError avec le détail exact en cas d'échec à n'importe quelle
    étape ; ne modifie la carte en base qu'en cas de succès complet."""
    sku = card["id"]
    image_urls = [u for u in [card.get("image_front_url"), card.get("image_back_url"), extra_image_url] if u]

    merchant_location_key = await get_inventory_location_key(access_token)
    if not merchant_location_key:
        raise EbayApiError(
            "Lieu d'expédition eBay",
            400,
            "Aucune inventory location eBay configurée. Crée un lieu d'expédition vendeur sur eBay avant de publier.",
        )

    quantity = _card_quantity(card)
    listing_description = build_listing_description(card, title, description)
    inventory_payload = {
        "availability": {"shipToLocationAvailability": {"quantity": quantity}},
        "condition": DEFAULT_CONDITION,
        "conditionDescriptors": DEFAULT_CONDITION_DESCRIPTORS,
        "product": {
            "title": title,
            "description": listing_description,
            "aspects": build_aspects(card),
            "imageUrls": image_urls,
        },
    }

    async with httpx.AsyncClient(timeout=20) as client:
        # 1. Inventory item + vérification d'une offer existante EN PARALLÈLE
        # (les deux sont indépendants) plutôt qu'en séquence, pour réduire le
        # temps total de la requête (risque de timeout d'un proxy intermédiaire
        # sur un enchaînement de plusieurs appels eBay).
        put_resp, offer_id = await asyncio.gather(
            _put_inventory_item_with_retry(client, access_token, sku, inventory_payload),
            _find_existing_offer_id(access_token, sku),
        )
        resp = put_resp
        if resp.status_code not in (200, 201, 204):
            raise EbayApiError("Création de la fiche produit", resp.status_code, resp.text)
        offer_body = {
            "sku": sku,
            "marketplaceId": SELL_MARKETPLACE_ID,
            "format": "FIXED_PRICE",
            "availableQuantity": quantity,
            "categoryId": category_id,
            "merchantLocationKey": merchant_location_key,
            "listingDescription": listing_description,
            "listingPolicies": {
                "paymentPolicyId": policies["payment"],
                "returnPolicyId": policies["return"],
                "fulfillmentPolicyId": policies["fulfillment"],
            },
            "pricingSummary": {"price": {"value": str(price), "currency": "EUR"}},
        }
        if allow_offers:
            best_offer_terms = {"bestOfferEnabled": True}
            if minimum_offer_price is not None:
                best_offer_terms["autoDeclinePrice"] = {
                    "value": f"{minimum_offer_price:.2f}",
                    "currency": "EUR",
                }
            offer_body["listingPolicies"]["bestOfferTerms"] = best_offer_terms
        if offer_id:
            offer = await _get_offer(client, access_token, offer_id)
            if offer and offer.get("categoryId") != category_id and offer.get("status") == "UNPUBLISHED":
                delete_resp = await client.delete(f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token))
                if delete_resp.status_code not in (200, 204, 404):
                    raise EbayApiError("Suppression de l'ancienne offre", delete_resp.status_code, delete_resp.text)
                offer_id = None

        if offer_id:
            resp = await client.put(f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token), json=offer_body)
            if resp.status_code not in (200, 204):
                raise EbayApiError("Mise à jour de l'offre", resp.status_code, resp.text)
        if not offer_id:
            resp = await client.post(f"{INVENTORY_API}/offer", headers=_sell_headers(access_token), json=offer_body)
            if resp.status_code not in (200, 201):
                raise EbayApiError("Création de l'offre", resp.status_code, resp.text)
            offer_id = resp.json().get("offerId")
            if not offer_id:
                raise EbayApiError("Création de l'offre", resp.status_code, "offerId manquant dans la réponse")

        # 3. Publish.
        resp = await client.post(f"{INVENTORY_API}/offer/{offer_id}/publish", headers=_sell_headers(access_token), json={})
        if resp.status_code not in (200, 201):
            raise EbayApiError("Publication de l'annonce", resp.status_code, resp.text)
        listing_id = resp.json().get("listingId")
        if not listing_id:
            raise EbayApiError("Publication de l'annonce", resp.status_code, "listingId manquant dans la réponse")

    ebay_url = f"https://www.ebay.fr/itm/{listing_id}"
    card_update = {
        "ebay_url": ebay_url,
        "ebay_offer_id": offer_id,
        "ebay_listing_id": listing_id,
        "ebay_price": price,
        "status": "a_vendre" if card.get("status") not in ("vendu",) else card["status"],
    }
    try:
        await update_card_fields(sku, card["user_id"], card_update)
    except RuntimeError as e:
        if "ebay_offer_id" not in str(e) and "ebay_listing_id" not in str(e):
            raise
        logger.warning(
            "Colonnes eBay offer/listing absentes dans Supabase; enregistrement minimal pour la carte %s",
            sku,
        )
        await update_card_fields(sku, card["user_id"], {
            "ebay_url": ebay_url,
            "ebay_price": price,
            "status": card_update["status"],
        })
    return {"published": True, "ebay_url": ebay_url, "listing_id": listing_id, "offer_id": offer_id}


async def withdraw_card(card: dict, access_token: str) -> dict:
    offer_id = card.get("ebay_offer_id")
    if not offer_id:
        raise EbayApiError("Retrait de l'annonce", 400, "Cette carte n'a pas d'annonce eBay connue.")

    async with httpx.AsyncClient(timeout=15) as client:
        resp = await client.post(f"{INVENTORY_API}/offer/{offer_id}/withdraw", headers=_sell_headers(access_token), json={})
    # 404 = déjà retirée côté eBay (offre inconnue) : on nettoie quand même la carte.
    if resp.status_code not in (200, 204, 404):
        raise EbayApiError("Retrait de l'annonce", resp.status_code, resp.text)

    await update_card_fields(card["id"], card["user_id"], {
        "ebay_url": None,
        "ebay_offer_id": None,
        "ebay_listing_id": None,
    })
    return {"withdrawn": True}


async def update_offer_price(card: dict, access_token: str, new_price: float) -> dict:
    offer_id = card.get("ebay_offer_id")
    if not offer_id:
        raise EbayApiError("Mise à jour du prix", 400, "Cette carte n'a pas d'annonce eBay connue.")

    async with httpx.AsyncClient(timeout=15) as client:
        resp = await client.get(f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token))
        if resp.status_code != 200:
            raise EbayApiError("Lecture de l'offre", resp.status_code, resp.text)
        offer = resp.json()
        offer["pricingSummary"] = {**offer.get("pricingSummary", {}), "price": {"value": str(new_price), "currency": "EUR"}}
        # Champs en lecture seule que l'API refuse en entrée.
        for ro_field in ("offerId", "listing", "status"):
            offer.pop(ro_field, None)

        resp = await client.put(f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token), json=offer)
        if resp.status_code not in (200, 204):
            raise EbayApiError("Mise à jour du prix", resp.status_code, resp.text)

    await update_card_fields(card["id"], card["user_id"], {"ebay_price": new_price})
    return {"updated": True, "price": new_price}


async def update_listing_quantity(
    card: dict,
    access_token: str,
    quantity: int,
    price: Optional[float] = None,
) -> dict:
    """Pousse l'état de la carte (stock, et prix si fourni) sur son annonce eBay
    en ligne — sens app -> eBay, l'inverse de `sync_sold_cards`. Met à jour la
    disponibilité de la fiche produit ET la quantité de l'offre, qui doivent
    rester cohérentes.

    Ne réécrit que ce qui diffère réellement côté eBay, et ne fait aucun appel
    d'écriture si tout est déjà aligné : le rattrapage est donc rejouable sans
    repousser tout le catalogue.

    Une quantité à 0 fait terminer l'annonce côté eBay — c'est le comportement
    attendu quand le stock tombe à zéro dans l'app."""
    offer_id = card.get("ebay_offer_id")
    sku = card["id"]
    if not offer_id:
        raise EbayApiError("Mise à jour de l'annonce", 400, "Cette carte n'a pas d'annonce eBay connue.")
    quantity = max(0, int(quantity))
    if price is not None and price <= 0:
        price = None

    async with httpx.AsyncClient(timeout=20) as client:
        item_resp, offer_resp = await asyncio.gather(
            client.get(f"{INVENTORY_API}/inventory_item/{sku}", headers=_sell_headers(access_token)),
            client.get(f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token)),
        )
        if item_resp.status_code != 200:
            raise EbayApiError("Lecture de la fiche produit", item_resp.status_code, item_resp.text)
        if offer_resp.status_code != 200:
            raise EbayApiError("Lecture de l'offre", offer_resp.status_code, offer_resp.text)
        item, offer = item_resp.json(), offer_resp.json()

        def _as_int(value) -> Optional[int]:
            try:
                return int(value)
            except (TypeError, ValueError):
                return None

        item_qty = _as_int((item.get("availability", {}).get("shipToLocationAvailability", {})).get("quantity"))
        offer_qty = _as_int(offer.get("availableQuantity"))

        current_price = None
        if price is not None:
            try:
                current_price = float((offer.get("pricingSummary", {}).get("price", {}) or {}).get("value"))
            except (TypeError, ValueError):
                current_price = None
        # Comparaison en centimes : eBay renvoie le prix en chaîne ("42.50"),
        # un == sur des flottants raterait des égalités évidentes.
        price_differs = price is not None and (
            current_price is None or round(current_price * 100) != round(price * 100)
        )

        # Rien à écrire si eBay est déjà aligné : évite un PUT inutile à chaque
        # enregistrement de carte et permet de relancer un rattrapage global
        # sans repousser tout le catalogue.
        if item_qty == quantity and offer_qty == quantity and not price_differs:
            return {"updated": False, "quantity": quantity, "unchanged": True}

        if item_qty != quantity:
            ship_to = item.setdefault("availability", {}).setdefault("shipToLocationAvailability", {})
            ship_to["quantity"] = quantity
            _sanitize_package_weight_and_size(item)
            put_item = await client.put(
                f"{INVENTORY_API}/inventory_item/{sku}", headers=_sell_headers(access_token), json=item
            )
            if put_item.status_code not in (200, 201, 204):
                raise EbayApiError("Mise à jour du stock (fiche produit)", put_item.status_code, put_item.text)

        if offer_qty != quantity or price_differs:
            offer["availableQuantity"] = quantity
            if price_differs:
                offer["pricingSummary"] = {
                    **offer.get("pricingSummary", {}),
                    "price": {"value": str(price), "currency": "EUR"},
                }
            for ro_field in ("offerId", "listing", "status"):
                offer.pop(ro_field, None)
            put_offer = await client.put(
                f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token), json=offer
            )
            if put_offer.status_code not in (200, 204):
                raise EbayApiError("Mise à jour de l'annonce (offre)", put_offer.status_code, put_offer.text)

    return {"updated": True, "quantity": quantity, "price": price, "unchanged": False}


SUPABASE_PAGE_SIZE = 1000


async def list_live_listing_cards(user_id: str) -> list[dict]:
    """Cartes de l'utilisateur ayant une annonce eBay en ligne (offre connue).

    Paginé : PostgREST plafonne le nombre de lignes par requête (1000 par
    défaut) et tronque SILENCIEUSEMENT au-delà — sans pagination, un vendeur
    avec plus de 1000 annonces n'en verrait jamais synchroniser davantage.
    L'ordre est fixé explicitement, sinon la pagination peut sauter ou répéter
    des lignes d'une page à l'autre."""
    rows: list[dict] = []
    offset = 0
    async with httpx.AsyncClient(timeout=20) as client:
        while True:
            resp = await client.get(
                f"{SUPABASE_URL}/rest/v1/cards",
                headers=_supabase_headers(),
                params={
                    "user_id": f"eq.{user_id}",
                    "ebay_offer_id": "not.is.null",
                    "ebay_url": "not.is.null",
                    "select": "*",
                    "order": "id.asc",
                    "limit": str(SUPABASE_PAGE_SIZE),
                    "offset": str(offset),
                },
            )
            if resp.status_code != 200:
                raise RuntimeError(f"Supabase list cards {resp.status_code}: {resp.text[:300]}")
            batch = resp.json()
            rows.extend(batch)
            if len(batch) < SUPABASE_PAGE_SIZE:
                break
            offset += SUPABASE_PAGE_SIZE
    return rows


SYNC_STOCK_CONCURRENCY = 3


async def sync_stock_to_ebay(
    access_token: str,
    user_id: str,
    *,
    offset: int = 0,
    batch: int = 15,
    card_ids: Optional[list[str]] = None,
) -> dict:
    """Rattrapage : pousse le stock de l'app sur les annonces eBay en ligne.
    Sert notamment aux cartes publiées avant la gestion du stock (quantité 1
    forcée à l'époque). Les annonces déjà à la bonne quantité sont ignorées
    (aucune écriture) ; chaque carte est isolée, une erreur n'interrompt pas le
    lot.

    Traité par LOTS (`offset`/`batch`) : un vendeur peut avoir des centaines
    d'annonces, et chacune coûte 2 à 4 appels eBay — tout faire dans une seule
    requête HTTP dépasserait le timeout du proxy devant le backend (le client
    verrait « Connexion au serveur impossible » alors que le traitement
    continue). Le frontend rappelle donc cet endpoint jusqu'à `done: true`.

    `card_ids` permet de ne retraiter qu'une liste précise de cartes (bouton
    « Réessayer les échecs ») ; dans ce cas le lot est traité en une fois."""
    if card_ids:
        fetched = await asyncio.gather(*(get_card(card_id, user_id) for card_id in card_ids))
        selection = [c for c in fetched if c and c.get("ebay_offer_id") and c.get("ebay_url")]
        total = len(card_ids)
        next_offset = total
        done = True
    else:
        cards = await list_live_listing_cards(user_id)
        total = len(cards)
        selection = cards[offset:offset + batch]
        next_offset = offset + batch
        done = next_offset >= total

    updated = 0
    unchanged = 0
    errors: list[dict] = []
    semaphore = asyncio.Semaphore(SYNC_STOCK_CONCURRENCY)

    async def process(card: dict) -> None:
        nonlocal updated, unchanged
        async with semaphore:
            quantity = _card_quantity(card) if card.get("status") != "vendu" else 0
            try:
                price = card.get("ebay_price") or card.get("price")
                result = await update_listing_quantity(
                    card, access_token, quantity, float(price) if price else None
                )
            except EbayApiError as e:
                errors.append({
                    "card_id": card.get("id"),
                    "player": card.get("player"),
                    "message": f"{e.step} : {e.body}",
                })
                return
            except Exception as e:  # noqa: BLE001 - on isole l'échec d'une carte
                logger.exception("Rattrapage stock eBay: échec inattendu sur la carte %s", card.get("id"))
                errors.append({"card_id": card.get("id"), "player": card.get("player"), "message": str(e)[:300]})
                return
            if result.get("unchanged"):
                unchanged += 1
            else:
                updated += 1

    await asyncio.gather(*(process(card) for card in selection))
    return {
        "done": done,
        "next_offset": next_offset,
        "total": total,
        "updated": updated,
        "unchanged": unchanged,
        "errors": errors,
    }


async def update_listing(
    card: dict,
    access_token: str,
    *,
    title: str,
    price: float,
    description: Optional[str] = None,
) -> dict:
    """Modifie une annonce eBay en ligne (créée par l'app) : met à jour le
    titre + la description sur l'inventory item, le prix + la description sur
    l'offre, puis republie pour pousser les changements en direct. `description`
    est du texte brut (converti en HTML comme à la publication)."""
    offer_id = card.get("ebay_offer_id")
    sku = card["id"]
    if not offer_id:
        raise EbayApiError("Modification de l'annonce", 400, "Cette carte n'a pas d'annonce eBay connue.")

    listing_description = build_listing_description(card, title, description)

    async with httpx.AsyncClient(timeout=20) as client:
        # 1. Fiche produit : titre + description (on préserve aspects/images/état).
        item_resp = await client.get(f"{INVENTORY_API}/inventory_item/{sku}", headers=_sell_headers(access_token))
        if item_resp.status_code != 200:
            raise EbayApiError("Lecture de la fiche produit", item_resp.status_code, item_resp.text)
        item = item_resp.json()
        product = item.setdefault("product", {})
        product["title"] = title
        product["description"] = listing_description
        _sanitize_package_weight_and_size(item)
        put_item = await client.put(
            f"{INVENTORY_API}/inventory_item/{sku}", headers=_sell_headers(access_token), json=item
        )
        if put_item.status_code not in (200, 201, 204):
            raise EbayApiError("Mise à jour de la fiche produit", put_item.status_code, put_item.text)

        # 2. Offre : prix + description.
        offer_resp = await client.get(f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token))
        if offer_resp.status_code != 200:
            raise EbayApiError("Lecture de l'offre", offer_resp.status_code, offer_resp.text)
        offer = offer_resp.json()
        offer["pricingSummary"] = {**offer.get("pricingSummary", {}), "price": {"value": str(price), "currency": "EUR"}}
        offer["listingDescription"] = listing_description
        for ro_field in ("offerId", "listing", "status"):
            offer.pop(ro_field, None)
        put_offer = await client.put(
            f"{INVENTORY_API}/offer/{offer_id}", headers=_sell_headers(access_token), json=offer
        )
        if put_offer.status_code not in (200, 204):
            raise EbayApiError("Mise à jour de l'offre", put_offer.status_code, put_offer.text)

        # 3. Republication pour pousser les changements sur l'annonce en ligne.
        pub = await client.post(
            f"{INVENTORY_API}/offer/{offer_id}/publish", headers=_sell_headers(access_token), json={}
        )
        if pub.status_code not in (200, 201):
            raise EbayApiError("Publication de l'annonce", pub.status_code, pub.text)
        listing_id = pub.json().get("listingId") or card.get("ebay_listing_id")

    await update_card_fields(sku, card["user_id"], {"ebay_price": price})
    return {"updated": True, "price": price, "listing_id": listing_id}


def _sanitize_package_weight_and_size(item: dict) -> None:
    """Retire d'un inventory item les valeurs de poids/dimensions invalides
    (absentes, nulles ou ≤ 0) que l'Inventory API renvoie parfois au GET mais
    refuse au PUT (errorId 25709). Modifie `item` en place. Les valeurs valides
    sont conservées telles quelles pour ne pas altérer l'annonce existante."""
    pkg = item.get("packageWeightAndSize")
    if not isinstance(pkg, dict):
        return

    def _valid_value(container: dict) -> bool:
        try:
            return float(container.get("value")) > 0
        except (TypeError, ValueError):
            return False

    weight = pkg.get("weight")
    if isinstance(weight, dict) and not _valid_value(weight):
        pkg.pop("weight", None)

    dimensions = pkg.get("dimensions")
    if isinstance(dimensions, dict):
        # Les dimensions sont un tout : si une seule cote est invalide, eBay
        # rejette l'ensemble — on retire le bloc dimensions complet.
        if not all(_valid_value({"value": dimensions.get(k)}) for k in ("length", "width", "height")):
            pkg.pop("dimensions", None)

    if not pkg:
        item.pop("packageWeightAndSize", None)


async def add_image_to_inventory_item(access_token: str, sku: str, image_url: str) -> str:
    """Ajoute `image_url` aux photos d'un inventory item (annonce publiée par
    CardVaults via `publish_card`, sku = card.id), pour les annonces où
    `ebay_trading.revise_item_pictures` (Trading API) échoue avec l'erreur
    « annonce créée via l'Inventory API, utilisez l'outil qui l'a créée »
    (voir `ebay_trading.is_inventory_based_error`). Renvoie "updated" si
    l'image a été ajoutée, "skipped" si elle était déjà présente.

    NOTE : on ajoute ici l'URL R2 d'origine (`image_url`, l'extra_image_url
    du vendeur), PAS l'URL EPS obtenue via `upload_image_to_eps`. Les autres
    photos d'un inventory item CardVaults sont déjà des URLs R2
    (`image_front_url`/`image_back_url`, voir `publish_card`) ; contrairement
    à la Trading API, l'Inventory API n'a aucune contrainte contre le mélange
    d'hébergeurs d'images externes, donc rien n'oblige — ni ne sert — à passer
    par EPS ici. On reste simplement homogène avec le reste de l'annonce.
    """
    step = "Lecture de la fiche produit"
    async with httpx.AsyncClient(timeout=15) as client:
        resp = await client.get(f"{INVENTORY_API}/inventory_item/{sku}", headers=_sell_headers(access_token))
        if resp.status_code != 200:
            raise EbayApiError(step, resp.status_code, resp.text)
        item = resp.json()

        product = item.setdefault("product", {})
        image_urls = product.get("imageUrls") or []
        if image_url in image_urls:
            return "skipped"
        product["imageUrls"] = [*image_urls, image_url]

        # eBay renvoie parfois dans le GET un poids/dimensions invalide (0, vide)
        # qu'il refuse ensuite en PUT (errorId 25709 « Valeur non valide pour
        # weight.value »). Comme on doit re-PUT la fiche entière pour ajouter une
        # photo, on nettoie ces champs facultatifs plutôt que de renvoyer une
        # valeur que l'API rejette.
        _sanitize_package_weight_and_size(item)

        step = "Mise à jour de la fiche produit"
        resp = await client.put(
            f"{INVENTORY_API}/inventory_item/{sku}",
            headers=_sell_headers(access_token),
            json=item,
        )
        if resp.status_code not in (200, 201, 204):
            raise EbayApiError(step, resp.status_code, resp.text)

    return "updated"
