import hashlib
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field, field_validator

from .auth import current_user
from .cards import supabase_headers
from .upload import _get_s3, R2_BUCKET_NAME, R2_PUBLIC_URL
from .salon import _withdraw_ebay
from services.card_taxonomy import apply_refine, card_fields, classify, refine_keywords, strip_grading
from services.vinted_draft import build_draft, ebay_sold_query, listing_price
from services.ebay_service import search_ebay_listings, search_ebay_sold
from services.extension_helpers import (
    allowed_image_url, allowed_source_url, annotate_comparables, build_browse_queries,
    build_search_queries, exclude_source_listing, merge_ranked_results, summarize_results,
)

router = APIRouter(prefix="/extension", tags=["extension"])

SUPABASE_URL = os.environ.get("SUPABASE_URL", "")
PAIRING_TTL_MINUTES = int(os.environ.get("EXTENSION_PAIRING_TTL_MINUTES", "10"))
TOKEN_TTL_DAYS = int(os.environ.get("EXTENSION_TOKEN_TTL_DAYS", "90"))
SPORTS = {"Basket", "Foot", "Baseball", "Football US", "Hockey", "WNBA", "Autre"}


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.isoformat()


def _code() -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    return "".join(secrets.choice(alphabet) for _ in range(6))


async def _rest(method: str, table: str, *, params=None, json=None, prefer=None):
    headers = supabase_headers()
    if prefer:
        headers["Prefer"] = prefer
    async with httpx.AsyncClient(timeout=15) as client:
        resp = await client.request(
            method,
            f"{SUPABASE_URL}/rest/v1/{table}",
            headers=headers,
            params=params,
            json=json,
        )
    if resp.status_code not in (200, 201, 204):
        raise HTTPException(status_code=502, detail="Extension storage unavailable")
    if resp.status_code == 204 or not resp.content:
        return None
    return resp.json()


async def current_extension_user(authorization: Optional[str] = Header(default=None)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="extension_token_required")
    token_hash = _hash(authorization[7:])
    rows = await _rest("GET", "extension_tokens", params={
        "token_hash": f"eq.{token_hash}",
        "revoked_at": "is.null",
        "expires_at": f"gt.{_iso(_now())}",
        "select": "id,user_id",
        "limit": "1",
    })
    if not rows:
        raise HTTPException(status_code=401, detail="extension_token_invalid")
    row = rows[0]
    await _rest("PATCH", "extension_tokens", params={"id": f"eq.{row['id']}"}, json={"last_used_at": _iso(_now())})
    return {"sub": row["user_id"], "token_id": row["id"]}


class PairingCreate(BaseModel):
    label: str = Field(default="Chrome", max_length=60)


class PairingApprove(BaseModel):
    code: str = Field(min_length=6, max_length=6)


class PairingExchange(BaseModel):
    pairing_id: str
    exchange_secret: str


@router.post("/pairings", status_code=201)
async def create_pairing(body: PairingCreate):
    pairing_id = str(uuid.uuid4())
    exchange_secret = secrets.token_urlsafe(32)
    code = _code()
    expires_at = _now() + timedelta(minutes=PAIRING_TTL_MINUTES)
    await _rest("POST", "extension_pairings", json={
        "id": pairing_id,
        "code": code,
        "exchange_secret_hash": _hash(exchange_secret),
        "label": body.label,
        "status": "pending",
        "expires_at": _iso(expires_at),
    }, prefer="return=minimal")
    return {
        "pairing_id": pairing_id,
        "exchange_secret": exchange_secret,
        "code": code,
        "approve_url": f"https://collection.cardvaults.app/extension/pair?code={code}",
        "expires_at": _iso(expires_at),
    }


@router.post("/pairings/approve")
async def approve_pairing(body: PairingApprove, user: dict = Depends(current_user)):
    code = body.code.upper()
    rows = await _rest("GET", "extension_pairings", params={
        "code": f"eq.{code}", "status": "eq.pending", "select": "id,expires_at", "limit": "1"
    })
    if not rows or datetime.fromisoformat(rows[0]["expires_at"].replace("Z", "+00:00")) <= _now():
        raise HTTPException(status_code=404, detail="Code expiré ou inconnu")
    await _rest("PATCH", "extension_pairings", params={"id": f"eq.{rows[0]['id']}"}, json={
        "status": "approved", "user_id": user["sub"], "approved_at": _iso(_now())
    })
    return {"approved": True}


@router.post("/pairings/exchange")
async def exchange_pairing(body: PairingExchange):
    rows = await _rest("GET", "extension_pairings", params={
        "id": f"eq.{body.pairing_id}", "exchange_secret_hash": f"eq.{_hash(body.exchange_secret)}",
        "status": "eq.approved", "select": "id,user_id,label,expires_at", "limit": "1"
    })
    if not rows or datetime.fromisoformat(rows[0]["expires_at"].replace("Z", "+00:00")) <= _now():
        raise HTTPException(status_code=409, detail="Appairage en attente ou expiré")
    token = secrets.token_urlsafe(48)
    expires_at = _now() + timedelta(days=TOKEN_TTL_DAYS)
    await _rest("POST", "extension_tokens", json={
        "user_id": rows[0]["user_id"], "token_hash": _hash(token), "pairing_id": rows[0]["id"],
        "label": rows[0]["label"], "expires_at": _iso(expires_at)
    }, prefer="return=minimal")
    await _rest("PATCH", "extension_pairings", params={"id": f"eq.{rows[0]['id']}"}, json={"status": "exchanged"})
    return {"token": token, "expires_at": _iso(expires_at)}


@router.get("/tokens")
async def list_tokens(user: dict = Depends(current_user)):
    return await _rest("GET", "extension_tokens", params={
        "user_id": f"eq.{user['sub']}", "select": "id,label,created_at,last_used_at,expires_at,revoked_at", "order": "created_at.desc"
    })


@router.delete("/tokens/{token_id}", status_code=204)
async def revoke_token(token_id: str, user: dict = Depends(current_user)):
    await _rest("PATCH", "extension_tokens", params={"id": f"eq.{token_id}", "user_id": f"eq.{user['sub']}"}, json={"revoked_at": _iso(_now())})


async def _download_image(url: str) -> tuple[bytes, str]:
    if not allowed_image_url(url):
        raise HTTPException(status_code=422, detail="Hôte image non autorisé")
    async with httpx.AsyncClient(timeout=15, follow_redirects=False) as client:
        async with client.stream("GET", url, headers={"User-Agent": "CardVaults-Scout/1.0"}) as resp:
            if resp.status_code != 200:
                raise HTTPException(status_code=422, detail="Image inaccessible")
            content_type = resp.headers.get("content-type", "").split(";", 1)[0]
            if content_type not in {"image/jpeg", "image/png", "image/webp"}:
                raise HTTPException(status_code=422, detail="Format image non autorisé")
            chunks = []
            size = 0
            async for chunk in resp.aiter_bytes():
                size += len(chunk)
                if size > 5_000_000:
                    raise HTTPException(status_code=413, detail="Image trop volumineuse")
                chunks.append(chunk)
    return b"".join(chunks), content_type


SOLD_LIMIT = 60
ACTIVE_LIMIT = 50
ENOUGH_COMPARABLES = 8


class ReferenceRefine(BaseModel):
    """Correction manuelle de la case de référence, depuis le panneau."""
    variant_text: Optional[str] = Field(default=None, max_length=60)
    grader: Optional[str] = Field(default=None, max_length=12)
    grade: Optional[float] = Field(default=None, ge=1, le=10)
    grade_label: Optional[str] = Field(default=None, max_length=20)


class AnalyzeRequest(BaseModel):
    source: Literal["vinted", "ebay"]
    source_url: str
    title: str = Field(min_length=2, max_length=500)
    displayed_price: Optional[float] = Field(default=None, ge=0)
    image_url: str
    query: Optional[str] = Field(default=None, max_length=300)
    condition: Optional[str] = Field(default=None, max_length=200)
    specifics: Optional[dict[str, str]] = None
    description: Optional[str] = Field(default=None, max_length=600)
    refine: Optional[ReferenceRefine] = None

    @field_validator("specifics")
    @classmethod
    def _bound_specifics(cls, value: Optional[dict]) -> Optional[dict]:
        """Les caractéristiques viennent du DOM : borner ce qui entre en base de règles."""
        if not value:
            return None
        return {str(k)[:80]: str(v)[:160] for k, v in list(value.items())[:40]}


async def _collect_sold(queries: list[str], title: str) -> tuple[list[dict], list[dict], list[str]]:
    """Ventes terminées : élargir la requête tant qu'on n'a pas de quoi comparer."""
    groups, searches, errors = [], [], []
    for query in queries:
        sold = await search_ebay_sold(query, max_results=SOLD_LIMIT)
        groups.append(sold.get("results", []))
        searches.append({"query": query, "count": len(sold.get("results", []))})
        if sold.get("error"):
            errors.append(sold["error"])
        if len(merge_ranked_results(groups, title)) >= ENOUGH_COMPARABLES:
            break
    return merge_ranked_results(groups, title), searches, errors


async def _collect_active(queries: list[str]) -> tuple[list[dict], list[dict], list[str]]:
    """Annonces actives : la Browse API combine les mots en ET, donc on raccourcit
    la requête jusqu'à ce qu'elle ramène quelque chose plutôt que de conclure
    à un marché vide."""
    searches, errors = [], []
    for query in queries:
        active = await search_ebay_listings(query, max_results=ACTIVE_LIMIT, marketplace_id="EBAY_FR")
        results = active.get("results", [])
        searches.append({"query": query, "count": len(results)})
        if active.get("error"):
            errors.append(active["error"])
            break
        if results:
            return results, searches, errors
    return [], searches, errors


@router.post("/analyze")
async def analyze(body: AnalyzeRequest, user: dict = Depends(current_extension_user)):
    if not allowed_source_url(body.source, body.source_url):
        raise HTTPException(status_code=422, detail="URL d'annonce non autorisée")

    reference = classify(body.title, condition=body.condition or "",
                         specifics=body.specifics, description=body.description or "")
    refine = body.refine.model_dump() if body.refine else None
    extra = refine_keywords(refine) if refine else []
    if refine:
        reference = apply_refine(reference, refine)

    # On cherche la carte, pas le slab : la note sert à ranger les résultats
    # dans leur case, la garder dans la requête viderait toutes les autres.
    subject = strip_grading(body.title) or body.title
    manual = body.query.strip() if body.query and body.query.strip() else ""
    sold_queries = [manual] if manual else build_search_queries(subject, extra)
    active_queries = [manual] if manual else build_browse_queries(subject, extra)

    sold_results, sold_searches, errors = await _collect_sold(sold_queries, body.title)
    active_results, active_searches, active_errors = await _collect_active(active_queries)
    errors.extend(active_errors)

    sold_results = exclude_source_listing(sold_results, body.source_url)
    active_results = exclude_source_listing(merge_ranked_results([active_results], body.title), body.source_url)
    return {
        "query": sold_queries[0], "queries": sold_queries,
        "reference": reference,
        "prefill": card_fields(reference, body.specifics, title=body.title),
        "searches": {"sold": sold_searches, "active": active_searches},
        "sold": summarize_results(annotate_comparables(sold_results, reference)),
        "active": summarize_results(annotate_comparables(active_results, reference)),
        "warnings": list(dict.fromkeys(errors)),
    }


class ExtensionCardCreate(BaseModel):
    source: Literal["vinted", "ebay"]
    source_url: str
    image_url: str
    displayed_price: Optional[float] = Field(default=None, ge=0)
    sport: Literal["Basket", "Foot", "Baseball", "Football US", "Hockey", "WNBA", "Autre"] = "Autre"
    player: Optional[str] = Field(default=None, max_length=120)
    team: Optional[str] = Field(default=None, max_length=120)
    year: Optional[str] = Field(default=None, max_length=20)
    brand: Optional[str] = Field(default=None, max_length=80)
    set_name: Optional[str] = Field(default=None, max_length=120)
    card_number: Optional[str] = Field(default=None, max_length=20)
    parallel_name: Optional[str] = Field(default=None, max_length=80)
    numbered: Optional[str] = Field(default=None, max_length=20)
    is_rookie: Optional[bool] = None
    grading_company: Optional[str] = Field(default=None, max_length=20)
    grading_grade: Optional[str] = Field(default=None, max_length=10)


def canonical_vinted_url(value: str) -> str:
    parsed = urlparse(value)
    if parsed.scheme != "https" or parsed.hostname not in {"vinted.fr", "www.vinted.fr"}:
        raise ValueError("URL Vinted invalide")
    if not re.fullmatch(r"/items/\d+(?:-[^/?#]+)?/?", parsed.path):
        raise ValueError("L'URL ne correspond pas à une annonce Vinted")
    return f"https://www.vinted.fr{parsed.path.rstrip('/')}"


class VintedListingAttach(BaseModel):
    # None détache l'annonce (bouton « Annuler » du panneau).
    url: Optional[str] = Field(default=None, min_length=20, max_length=500)
    # Statut à remettre en détachant (celui d'avant l'association).
    restore_status: Optional[Literal["collection", "a_vendre"]] = None

    @field_validator("url")
    @classmethod
    def validate_listing_url(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        return canonical_vinted_url(value)


@router.patch("/cards/{card_id}/vinted-listing")
async def attach_vinted_listing(
    card_id: str,
    body: VintedListingAttach,
    user: dict = Depends(current_extension_user),
):
    rows = await _rest("GET", "cards", params={
        "id": f"eq.{card_id}", "user_id": f"eq.{user['sub']}", "select": "id", "limit": "1"
    })
    if not rows:
        raise HTTPException(status_code=404, detail="Carte introuvable")
    # Une annonce ne vaut que pour une carte. Scout relit alors le profil et trouve la nouvelle.
    listing = re.search(r"/items/(\d+)", body.url or "")
    if listing:
        others = await _rest("GET", "cards", params={
            "user_id": f"eq.{user['sub']}", "id": f"neq.{card_id}",
            "vinted_url": f"like.*/items/{listing[1]}*", "select": "vinted_url"}) or []
        if any(re.search(rf"/items/{listing[1]}(?!\d)", o.get("vinted_url") or "") for o in others):
            raise HTTPException(status_code=409, detail="Cette annonce est déjà associée à une autre carte")
    status = "a_vendre" if body.url else (body.restore_status or "a_vendre")
    updated = await _rest(
        "PATCH",
        "cards",
        params={"id": f"eq.{card_id}", "user_id": f"eq.{user['sub']}"},
        json={"vinted_url": body.url, "status": status},
        prefer="return=representation",
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Carte introuvable")
    return {"card_id": card_id, "vinted_url": body.url, "status": status}


async def extra_image_url(user_id: str) -> Optional[str]:
    """3e photo des annonces : uniquement celle que le compte a envoyée pour Vinted."""
    own = await _rest("GET", "vinted_auto_settings", params={
        "user_id": f"eq.{user_id}", "select": "extra_image_url", "limit": "1"})
    return (own[0].get("extra_image_url") if own else None) or None


async def _draft_style(user_id: str) -> dict:
    rows = await _rest("GET", "vinted_auto_settings", params={
        "user_id": f"eq.{user_id}", "select": "description_template,hashtag_prefix", "limit": "1"})
    row = rows[0] if rows else {}
    return {"template": row.get("description_template"), "prefix": row.get("hashtag_prefix")}


VINTED_QUEUE_FIELDS = (
    "id,sport,status,player,team,year,brand,set_name,insert_name,parallel_name,card_number,numbered,"
    "is_rookie,card_type,condition_notes,grading_company,grading_grade,image_front_url,image_back_url,price,vinted_price,created_at"
)


@router.get("/vinted-queue")
async def vinted_queue(user: dict = Depends(current_extension_user)):
    """Cartes à publier sur Vinted (pas encore en ligne, avec photo), avec le
    texte d'annonce prêt à coller et la recherche eBay des ventes. Les cartes
    sans prix sont incluses : le panneau demande le prix avant de remplir.
    Le panneau filtre ensuite (à vendre par défaut, ou la sélection de l'app)."""
    rows = await _rest("GET", "cards", params={
        "user_id": f"eq.{user['sub']}",
        "status": "in.(collection,a_vendre)",
        "vinted_url": "is.null",
        "image_front_url": "not.is.null",
        "select": VINTED_QUEUE_FIELDS,
        "order": "created_at.desc",
        "limit": "1000",
    }) or []
    style = await _draft_style(user["sub"])  # une seule lecture, pas une par carte
    extra = await extra_image_url(user["sub"])
    out = []
    for card in rows:
        price = listing_price(card)
        out.append({
            "id": card["id"],
            "status": card["status"],
            "player": card.get("player"),
            "team": card.get("team"),
            "year": card.get("year"),
            "set_name": card.get("set_name") or card.get("brand"),
            "variant": card.get("insert_name") or (card.get("parallel_name") if card.get("parallel_name") not in (None, "Base") else None),
            "numbered": card.get("numbered"),
            "image_front_url": card.get("image_front_url"),
            "image_back_url": card.get("image_back_url"),
            "extra_image_url": extra,
            "price": price if price and price > 0 else None,
            "draft": build_draft(card, **style),
            "ebay_query": ebay_sold_query(card),
        })
    return out


# ── Rattrapage : synchroniser les annonces Vinted existantes ────────────────

SYNC_FIELDS = VINTED_QUEUE_FIELDS + ",vinted_url,ebay_offer_id"


@router.get("/vinted-sync/cards")
async def vinted_sync_cards(user: dict = Depends(current_extension_user)):
    """Toutes les cartes (hors brouillons) avec leur lien Vinted actuel, pour
    les rapprocher des annonces du profil : liens à vérifier, statuts à mettre
    à jour. Le titre est celui que l'extension met dans l'annonce."""
    rows = await _rest("GET", "cards", params={
        "user_id": f"eq.{user['sub']}",
        "status": "in.(collection,a_vendre,reserve,vendu)",
        "select": SYNC_FIELDS,
        "limit": "5000",
    }) or []
    return [{
        "id": c["id"],
        "status": c["status"],
        "player": c.get("player"),
        "team": c.get("team"),
        "year": c.get("year"),
        "set_name": c.get("set_name") or c.get("brand"),
        "variant": c.get("insert_name") or (c.get("parallel_name") if c.get("parallel_name") not in (None, "Base") else None),
        "numbered": c.get("numbered"),
        "price": listing_price(c),
        "vinted_url": c.get("vinted_url"),
        "image_front_url": c.get("image_front_url"),
        "title": build_draft(c)["title"],
    } for c in rows]


class SyncAction(BaseModel):
    card_id: str = Field(min_length=1, max_length=64)
    vinted_url: Optional[str] = Field(default=None, max_length=500)
    clear_url: bool = False
    status: Optional[Literal["collection", "a_vendre", "reserve", "vendu"]] = None
    price: Optional[float] = Field(default=None, gt=0, le=100000)

    @field_validator("vinted_url")
    @classmethod
    def validate_url(cls, value: Optional[str]) -> Optional[str]:
        return canonical_vinted_url(value) if value else None


class SyncBody(BaseModel):
    actions: list[SyncAction] = Field(max_length=500)


@router.post("/vinted-sync/apply")
async def vinted_sync_apply(body: SyncBody, user: dict = Depends(current_extension_user)):
    """Applique les changements validés dans le panneau : lien Vinted (corrigé
    ou retiré), statut, prix de vente. Une carte passée en « vendu » perd aussi
    son annonce eBay (retrait automatique, comme au Salon)."""
    user_id = user["sub"]
    updated, errors, sold_ids = 0, [], []
    for action in body.actions:
        payload: dict = {}
        if action.clear_url:
            payload["vinted_url"] = None
        elif action.vinted_url:
            payload["vinted_url"] = action.vinted_url
        if action.status:
            payload["status"] = action.status
        if action.price is not None:
            payload["price"] = payload["vinted_price"] = round(action.price, 2)
        if action.status == "vendu":
            # Vendue sur Vinted : prix de l'annonce. Vendue ailleurs : canal inconnu, prix inconnu.
            payload["sold_channel"] = "vinted" if action.price is not None else "autre"
            payload["sold_price"] = round(action.price, 2) if action.price is not None else None
        elif action.status:
            payload.update({"sold_price": None, "sold_at": None, "sold_channel": None})
        if not payload:
            continue
        try:
            rows = await _rest("PATCH", "cards", params={"id": f"eq.{action.card_id}", "user_id": f"eq.{user_id}"}, json=payload, prefer="return=representation")
        except HTTPException:
            rows = None
        if not rows:
            errors.append(action.card_id)
            continue
        updated += 1
        if action.status == "vendu":
            sold_ids.append(action.card_id)
    ebay = {"withdrawn": 0, "failed": []}
    if sold_ids:
        sold = await _rest("GET", "cards", params={
            "user_id": f"eq.{user_id}", "id": f"in.({','.join(sold_ids)})", "select": "*",
        }) or []
        ebay = await _withdraw_ebay(user_id, sold)
    return {"updated": updated, "errors": errors, "ebay_withdrawn": ebay["withdrawn"], "ebay_failed": ebay["failed"]}


class PriceUpdate(BaseModel):
    price: float = Field(gt=0, le=100000)


@router.patch("/cards/{card_id}/price")
async def set_price(card_id: str, body: PriceUpdate, user: dict = Depends(current_extension_user)):
    """Prix de vente fixé depuis le panneau Vinted. Même règle que l'app :
    `price` et `vinted_price` portent la même valeur."""
    price = round(body.price, 2)
    updated = await _rest(
        "PATCH", "cards",
        params={"id": f"eq.{card_id}", "user_id": f"eq.{user['sub']}"},
        json={"price": price, "vinted_price": price},
        prefer="return=representation",
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Carte introuvable")
    return {"card_id": card_id, "price": price}


@router.post("/cards", status_code=201)
async def create_extension_card(body: ExtensionCardCreate, user: dict = Depends(current_extension_user)):
    if not allowed_source_url(body.source, body.source_url):
        raise HTTPException(status_code=422, detail="URL d'annonce non autorisée")
    url_field = "vinted_url" if body.source == "vinted" else "ebay_url"
    existing = await _rest("GET", "cards", params={
        "user_id": f"eq.{user['sub']}", url_field: f"eq.{body.source_url}", "select": "*", "limit": "1"
    })
    if existing:
        return {"card": existing[0], "created": False}
    image, content_type = await _download_image(body.image_url)
    payload = body.model_dump(exclude={"source", "source_url", "image_url", "displayed_price"}, exclude_none=True)
    # Un champ laissé vide dans le panneau reste vide dans CardVaults : mieux
    # vaut un trou visible qu'une chaîne vide à nettoyer plus tard.
    payload = {key: value for key, value in payload.items() if value != ""}
    payload.update({
        "user_id": user["sub"], "status": "collection", "quantity": 1,
        "purchase_price": body.displayed_price, url_field: body.source_url,
    })
    rows = await _rest("POST", "cards", json=payload, prefer="return=representation")
    card = rows[0]
    path = f"{user['sub']}/{card['id']}_front.jpg"
    try:
        _get_s3().put_object(Bucket=R2_BUCKET_NAME, Key=path, Body=image, ContentType=content_type)
        image_url = f"{R2_PUBLIC_URL}/{path}"
        updated = await _rest("PATCH", "cards", params={"id": f"eq.{card['id']}", "user_id": f"eq.{user['sub']}"}, json={"image_front_url": image_url})
        card = updated[0] if updated else {**card, "image_front_url": image_url}
    except Exception:
        await _rest("DELETE", "cards", params={"id": f"eq.{card['id']}", "user_id": f"eq.{user['sub']}"})
        raise HTTPException(status_code=502, detail="Copie de l'image impossible")
    return {"card": card, "created": True}
