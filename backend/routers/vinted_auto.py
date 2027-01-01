"""Publication Vinted du soir (page /soir, réservée à Xavier).

L'app autorise des cartes (file), l'extension Scout du Mac vient les chercher
une par une à partir de 19 h. Le plafond du jour, l'heure et l'espacement sont
appliqués en base (fonction `vinted_auto_claim`), pas dans l'extension.
"""
import asyncio
import io
from datetime import timedelta
from typing import Literal, Optional
from uuid import UUID

import httpx
import json
import logging
import re
import zipfile
import pathlib

from fastapi import APIRouter, Depends, HTTPException, Path, Response, File, UploadFile
from PIL import Image, ImageOps
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, field_validator

from services.vinted_draft import build_draft, listing_price
from . import extension
from .admin import ADMIN_EMAIL
from . import upload
from .auth import current_user
from .upload import R2_PUBLIC_URL
from .extension import VINTED_QUEUE_FIELDS, _iso, _now, canonical_vinted_url, current_extension_user

router = APIRouter(tags=["vinted-auto"])

# Identifiants par requête : au-delà, l'adresse PostgREST devient trop longue.
CHUNK = 100
ACTIVE = "in.(queued,publishing,check,failed)"
DEFAULTS = {"enabled": False, "daily_max": 10, "start_hour": 19, "paused_reason": None, "last_seen_at": None,
            "description_template": None, "hashtag_prefix": None, "daily_limit": 10, "allowed": False, "scout_version": None, "slots": None}
# Deux annonces ratées le même soir : le formulaire Vinted a sans doute changé, on arrête.
MAX_FAILURES = 2


async def _by_ids(table: str, column: str, ids: list[str], params: dict) -> list[dict]:
    rows: list[dict] = []
    for n in range(0, len(ids), CHUNK):
        rows += await extension._rest("GET", table, params={**params, column: f"in.({','.join(ids[n:n + CHUNK])})"}) or []
    return rows


async def _settings(user_id: str) -> dict:
    rows = await extension._rest("GET", "vinted_auto_settings", params={
        "user_id": f"eq.{user_id}", "select": ",".join(DEFAULTS), "limit": "1"})
    return rows[0] if rows else dict(DEFAULTS)


async def _save_settings(user_id: str, changes: dict) -> dict:
    values = {"updated_at": _iso(_now()), **changes}
    # Modifier d'abord : un « upsert » vérifie les contraintes sur une ligne neuve (plafond 10)
    # et refusait tout réglage au-dessus de 10 pour les comptes autorisés à plus.
    rows = await extension._rest("PATCH", "vinted_auto_settings", params={"user_id": f"eq.{user_id}"},
                                 json=values, prefer="return=representation")
    if not rows:
        rows = await extension._rest("POST", "vinted_auto_settings", json={"user_id": user_id, **values},
                                     prefer="return=representation")
    return {k: rows[0].get(k) for k in DEFAULTS}


async def require_soir(user: dict = Depends(current_user)) -> dict:
    """Le propriétaire de l'appli, ou un compte à qui l'accès a été ouvert en base."""
    if user.get("email") != ADMIN_EMAIL:
        rows = await extension._rest("GET", "vinted_auto_settings", params={
            "user_id": f"eq.{user['sub']}", "allowed": "is.true", "select": "user_id", "limit": "1"})
        if not rows:
            raise HTTPException(status_code=403, detail="Accès non ouvert")
    return user


async def draft_style(user_id: str) -> dict:
    settings = await _settings(user_id)
    return {"template": settings.get("description_template"), "prefix": settings.get("hashtag_prefix")}


SCOUT_ZIP = pathlib.Path(__file__).resolve().parent.parent / "assets" / "scout.zip"


@router.get("/vinted-auto/scout.zip")
async def download_scout(user: dict = Depends(require_soir)):
    """L'extension à installer, pour les seuls comptes qui ont accès à la page."""
    return FileResponse(SCOUT_ZIP, media_type="application/zip", filename="scout.zip")


PHOTO_MAX_BYTES = 8 * 1024 * 1024


@router.get("/vinted-auto/photo")
async def get_photo(user: dict = Depends(require_soir)):
    return {"url": await extension.extra_image_url(user["sub"])}


@router.post("/vinted-auto/photo")
async def set_photo(file: UploadFile = File(...), user: dict = Depends(require_soir)):
    if (file.content_type or "").lower() != "image/jpeg":
        raise HTTPException(status_code=415, detail="Format accepté : JPEG")
    content = await file.read()
    if not content or len(content) > PHOTO_MAX_BYTES:
        raise HTTPException(status_code=413, detail="Image vide ou trop lourde (8 Mo maximum)")
    key = f"{user['sub']}/vinted-extra.jpg"
    upload._get_s3().put_object(Bucket=upload.R2_BUCKET_NAME, Key=key, Body=content, ContentType="image/jpeg")
    url = f"{upload.R2_PUBLIC_URL}/{key}?v={int(_now().timestamp())}"
    await _save_settings(user["sub"], {"extra_image_url": url})
    return {"url": url}


@router.delete("/vinted-auto/photo")
async def remove_photo(user: dict = Depends(require_soir)):
    await _save_settings(user["sub"], {"extra_image_url": ""})
    return {"url": None}


def latest_scout() -> str:
    with zipfile.ZipFile(SCOUT_ZIP) as z:
        return json.loads(z.read("scout/manifest.json"))["version"]


class DescriptionUpdate(BaseModel):
    template: str = Field(max_length=1500)


SAMPLE = {"player": "Anthony Edwards", "team": "Minnesota Timberwolves", "brand": "Panini", "set_name": "Prizm",
          "year": "2023-24", "parallel_name": "Silver Prizm", "card_number": "5", "numbered": "12/99", "price": 10}


@router.get("/vinted-auto/description")
async def get_description(user: dict = Depends(require_soir)):
    style = await draft_style(user["sub"])
    return {"template": style["template"] or "", "preview": build_draft(SAMPLE, **style)["description"]}


@router.put("/vinted-auto/description")
async def save_description(body: DescriptionUpdate, user: dict = Depends(require_soir)):
    await _save_settings(user["sub"], {"description_template": body.template.strip() or None})
    return await get_description(user)


@router.get("/vinted-auto")
async def get_queue(user: dict = Depends(require_soir)):
    fields = "id,card_id,status,position,vinted_url,error,claimed_at,finished_at,created_at"
    active = await extension._rest("GET", "vinted_auto_items", params={
        "user_id": f"eq.{user['sub']}", "status": ACTIVE, "select": fields, "order": "position.asc,created_at.asc"})
    published = await extension._rest("GET", "vinted_auto_items", params={
        "user_id": f"eq.{user['sub']}", "status": "eq.published", "select": fields, "order": "finished_at.desc", "limit": "100"})
    return {"settings": await _settings(user["sub"]), "items": active or [], "published": published or [],
            "scout_latest": latest_scout()}


@router.get("/vinted-auto/cards")
async def get_cards(user: dict = Depends(require_soir)):
    """Cartes à vendre publiables, plus celles déjà passées par la file, avec le texte exact de l'annonce."""
    mine = {"user_id": f"eq.{user['sub']}", "select": VINTED_QUEUE_FIELDS + ",vinted_url"}
    style = await draft_style(user["sub"])
    cards, page = [], None
    while page is None or len(page) == 1000:  # la base rend 1000 lignes au plus par requête
        page = await extension._rest("GET", "cards", params={
            **mine, "status": "eq.a_vendre", "vinted_url": "is.null", "image_front_url": "not.is.null",
            "order": "created_at.desc,id", "limit": "1000", "offset": str(len(cards))}) or []
        cards += page
    cards = [c for c in cards if (listing_price(c) or 0) > 0]
    known = {c["id"] for c in cards}
    items = await extension._rest("GET", "vinted_auto_items", params={
        "user_id": f"eq.{user['sub']}", "select": "card_id", "order": "created_at.desc", "limit": "1000"}) or []
    missing = [i for i in dict.fromkeys(r["card_id"] for r in items) if i not in known]
    if missing:
        cards += await _by_ids("cards", "id", missing, mine)
    return [{
        "id": c["id"], "sport": c.get("sport"), "player": c.get("player"), "team": c.get("team"), "year": c.get("year"),
        "set_name": c.get("set_name") or c.get("brand"), "numbered": c.get("numbered"),
        "variant": " ".join(v for v in (c.get("insert_name"), c.get("parallel_name") if c.get("parallel_name") != "Base" else None) if v) or None,
        "front": c.get("image_front_url"), "back": c.get("image_back_url"), "created_at": c.get("created_at"),
        "price": listing_price(c), "title": draft["title"], "description": draft["description"],
        "publishable": c["id"] in known,
    } for c in cards for draft in [build_draft(c, **style)]]


def _shrink(data: bytes) -> bytes:
    image = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
    image.thumbnail((480, 640))
    out = io.BytesIO()
    image.save(out, "JPEG", quality=76, optimize=True)
    return out.getvalue()


PHOTO_PATH = r"^[0-9a-f-]{36}/(?:imports/[0-9a-f-]{36}/)?[\w-]+\.(?:jpe?g|png|webp)$"


@router.get("/vinted-auto/thumb/{path:path}")
async def thumb(path: str = Path(pattern=PHOTO_PATH)):
    """Miniature d'une photo de carte (l'original pèse environ 300 Ko, déjà public sur R2)."""
    async with httpx.AsyncClient(timeout=20) as client:
        resp = await client.get(f"{R2_PUBLIC_URL.rstrip('/')}/{path}")
    if resp.status_code != 200 or len(resp.content) > 15_000_000:
        raise HTTPException(status_code=404, detail="Photo introuvable")
    try:
        small = await asyncio.to_thread(_shrink, resp.content)
    except (OSError, ValueError, Image.DecompressionBombError):
        raise HTTPException(status_code=404, detail="Photo illisible")
    return Response(small, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=604800"})


def _words(name):
    return set((name or "Base").lower().split()) - {"prizm", "prizms", "parallel"}


@router.get("/vinted-auto/checks")
async def get_checks(user: dict = Depends(require_soir)):
    """Versions proposées par la lecture eBay, à confirmer une par une. Les plus chères d'abord."""
    runs = await extension._rest("GET", "pricing_runs", params={
        "user_id": f"eq.{user['sub']}", "model": "eq.ebay-check", "status": "eq.pending",
        "select": "id,card_id,kept,proposed_price", "limit": "1000"}) or []
    cards = {c["id"]: c for c in await _by_ids("cards", "id", [r["card_id"] for r in runs], {
        "user_id": f"eq.{user['sub']}", "status": "eq.a_vendre", "vinted_url": "is.null", "select": VINTED_QUEUE_FIELDS})}
    out = []
    for run in runs:
        card, info = cards.get(run["card_id"]), run["kept"][0]
        if not card:
            continue
        # Rien à montrer si « Oui » ne changerait ni le nom (hors « Prizm ») ni le prix.
        new = run.get("proposed_price")
        if _words(info["parallel"]) == _words(card.get("parallel_name")) and (new is None or float(new) == float(listing_price(card) or 0)):
            continue
        out.append({
            "id": run["id"], "player": card.get("player"), "numbered": card.get("numbered"),
            "set_name": card.get("set_name"), "year": card.get("year"), "insert": card.get("insert_name"), "front": card.get("image_front_url"), "back": card.get("image_back_url"),
            "current": card.get("parallel_name") or "Base", "proposed": info["parallel"], "image": info.get("img"),
            "price": listing_price(card), "new_price": run.get("proposed_price"), "sales": info.get("sales"),
        })
    return sorted(out, key=lambda c: -float(c["price"] or 0))


class CheckAnswer(BaseModel):
    ok: bool


@router.post("/vinted-auto/checks/{run_id}", status_code=204)
async def answer_check(run_id: UUID, body: CheckAnswer, user: dict = Depends(require_soir)):
    mine = {"user_id": f"eq.{user['sub']}"}
    run_filter = {**mine, "id": f"eq.{run_id}", "model": "eq.ebay-check", "status": "eq.pending"}
    runs = await extension._rest("GET", "pricing_runs", params={**run_filter, "select": "*"})
    if not runs:
        raise HTTPException(status_code=409, detail="Déjà traitée")
    run, info, now = runs[0], runs[0]["kept"][0], _iso(_now())
    if not body.ok:
        await extension._rest("PATCH", "pricing_runs", params=run_filter, json={"status": "rejected", "decided_at": now})
        return
    card_filter = {**mine, "id": f"eq.{run['card_id']}"}
    cards = await extension._rest("GET", "cards", params={**card_filter, "select": "parallel_name,price,vinted_price,status"})
    card = cards[0] if cards else None
    # La fiche a pu changer depuis la proposition : on ne l'écrase pas.
    if not card or card["status"] != "a_vendre" or (card.get("parallel_name") or "Base") not in (info["old_parallel"], info["parallel"]):
        raise HTTPException(status_code=409, detail="La carte a changé depuis la proposition")
    # L'ancien prix est noté avant toute écriture sur la carte.
    if run.get("old_price") is None and run.get("old_vinted_price") is None:
        await extension._rest("PATCH", "pricing_runs", params=run_filter,
                              json={"old_price": card.get("price"), "old_vinted_price": card.get("vinted_price")})
    changes = {"parallel_name": info["parallel"]}
    if run.get("proposed_price") is not None:
        changes.update(price=run["proposed_price"], vinted_price=run["proposed_price"])
    await extension._rest("PATCH", "cards", params=card_filter, json=changes)
    await extension._rest("PATCH", "pricing_runs", params=run_filter,
                          json={"status": "accepted", "model": "ebay-price-guide", "decided_at": now})


class QueueAdd(BaseModel):
    card_ids: list[UUID] = Field(min_length=1, max_length=1000)


@router.post("/vinted-auto/items", status_code=201)
async def add_items(body: QueueAdd, user: dict = Depends(require_soir)):
    ids = list(dict.fromkeys(str(i) for i in body.card_ids))
    cards = await _by_ids("cards", "id", ids, {
        "user_id": f"eq.{user['sub']}", "status": "in.(collection,a_vendre)",
        "vinted_url": "is.null", "image_front_url": "not.is.null", "select": "id,price,vinted_price"})
    already = await _by_ids("vinted_auto_items", "card_id", ids, {
        "user_id": f"eq.{user['sub']}", "status": ACTIVE, "select": "card_id"})
    skip = {r["card_id"] for r in already}
    ok = {c["id"] for c in cards if (listing_price(c) or 0) > 0} - skip
    base = _now().timestamp()
    rows = [{"user_id": user["sub"], "card_id": cid, "position": base + n / 1000}
            for n, cid in enumerate(i for i in ids if i in ok)]
    if rows:
        await extension._rest("POST", "vinted_auto_items", json=rows, prefer="return=minimal")
    return {"added": len(rows), "skipped": len(ids) - len(rows)}


@router.post("/vinted-auto/items/remove", status_code=204)
async def remove_cards(body: QueueAdd, user: dict = Depends(require_soir)):
    """Retire un lot (une équipe) ; une carte en cours ou à vérifier n'est pas touchée."""
    ids = list(dict.fromkeys(str(i) for i in body.card_ids))
    for n in range(0, len(ids), CHUNK):
        await extension._rest("DELETE", "vinted_auto_items", params={
            "user_id": f"eq.{user['sub']}", "status": "eq.queued", "card_id": f"in.({','.join(ids[n:n + CHUNK])})"})


@router.delete("/vinted-auto/items", status_code=204)
async def clear_queue(user: dict = Depends(require_soir)):
    """Vide ce qui attend ; une carte en cours ou à vérifier n'est pas touchée."""
    await extension._rest("DELETE", "vinted_auto_items", params={"user_id": f"eq.{user['sub']}", "status": "eq.queued"})


@router.delete("/vinted-auto/items/{item_id}", status_code=204)
async def remove_item(item_id: UUID, user: dict = Depends(require_soir)):
    await extension._rest("DELETE", "vinted_auto_items", params={
        "id": f"eq.{item_id}", "user_id": f"eq.{user['sub']}", "status": "in.(queued,check,failed)"})


class ItemUpdate(BaseModel):
    action: Literal["first", "retry"]


@router.patch("/vinted-auto/items/{item_id}")
async def update_item(item_id: UUID, body: ItemUpdate, user: dict = Depends(require_soir)):
    mine = {"user_id": f"eq.{user['sub']}"}
    if body.action == "first":
        head = await extension._rest("GET", "vinted_auto_items", params={
            **mine, "status": "eq.queued", "select": "position", "order": "position.asc", "limit": "1"})
        changes, allowed = {"position": (head[0]["position"] if head else 0) - 1}, "eq.queued"
    else:
        changes, allowed = {"status": "queued", "error": None, "finished_at": None, "position": _now().timestamp()}, "in.(check,failed)"
    rows = await extension._rest("PATCH", "vinted_auto_items", params={**mine, "id": f"eq.{item_id}", "status": allowed},
                                 json=changes, prefer="return=representation")
    if not rows:
        raise HTTPException(status_code=409, detail="Cette carte vient de changer d'état. Recharge la file.")
    return {"ok": True}


class Slot(BaseModel):
    hour: int = Field(ge=8, le=21)
    count: int = Field(ge=1, le=80)


class SettingsUpdate(BaseModel):
    enabled: Optional[bool] = None
    daily_max: Optional[int] = Field(default=None, ge=1, le=80)
    start_hour: Optional[int] = Field(default=None, ge=8, le=21)
    slots: Optional[list[Slot]] = Field(default=None, max_length=3)


@router.put("/vinted-auto/settings")
async def update_settings(body: SettingsUpdate, user: dict = Depends(require_soir)):
    changes = body.model_dump(exclude_none=True)
    if body.slots is not None:
        if len({s.hour for s in body.slots}) != len(body.slots):
            raise HTTPException(status_code=422, detail="Deux créneaux à la même heure")
        if body.slots:  # le total et le premier départ découlent des créneaux
            total = sum(s.count for s in body.slots)
            if total > (await _settings(user["sub"]))["daily_limit"]:
                raise HTTPException(status_code=422, detail="Au-dessus du maximum de ce compte")
            changes.update(daily_max=total, start_hour=min(s.hour for s in body.slots),
                           slots=sorted(changes["slots"], key=lambda s: s["hour"]))
        else:
            changes["slots"] = None
    if body.daily_max and body.daily_max > (await _settings(user["sub"]))["daily_limit"]:
        raise HTTPException(status_code=422, detail="Au-dessus du maximum de ce compte")
    if body.enabled is not None:
        changes["paused_reason"] = None
    return await _save_settings(user["sub"], changes)


# ── Côté extension ──────────────────────────────────────────────────────────

@router.post("/extension/vinted-auto/claim")
async def claim(v: Optional[str] = None, user: dict = Depends(current_extension_user)):
    if v and re.fullmatch(r"[0-9.]{1,20}", v):
        await extension._rest("PATCH", "vinted_auto_settings", params={"user_id": f"eq.{user['sub']}"}, json={"scout_version": v})
    result = await extension._rest("POST", "rpc/vinted_auto_claim", json={"p_user_id": user["sub"]})
    if result.get("state") != "job":
        return {"state": result.get("state"), "job": None}
    cards = await extension._rest("GET", "cards", params={
        "id": f"eq.{result['card_id']}", "user_id": f"eq.{user['sub']}", "select": VINTED_QUEUE_FIELDS, "limit": "1"})
    if not cards:
        raise HTTPException(status_code=404, detail="Carte introuvable")
    card = cards[0]
    return {"state": "job", "job": {
        "item_id": result["item_id"], "card_id": card["id"], "player": card.get("player"),
        "status": card["status"], "numbered": card.get("numbered"),
        "image_front_url": card.get("image_front_url"), "image_back_url": card.get("image_back_url"),
        "extra_image_url": await extension.extra_image_url(user["sub"]),
        "draft": build_draft(card, **await draft_style(user["sub"])),
    }}


class AutoResult(BaseModel):
    # failed : rien n'est parti ; check : clic fait, annonce non retrouvée ; blocked : Vinted refuse l'accès.
    state: Literal["published", "failed", "check", "blocked"]
    url: Optional[str] = Field(default=None, max_length=500)
    error: Optional[str] = Field(default=None, max_length=300)
    # Journal des étapes de la publication, pour comprendre un échec chez quelqu'un d'autre.
    trace: Optional[list[dict]] = Field(default=None, max_length=200)

    @field_validator("url")
    @classmethod
    def _url(cls, value: Optional[str]) -> Optional[str]:
        return canonical_vinted_url(value) if value else None


@router.post("/extension/vinted-auto/items/{item_id}/result")
async def report(item_id: UUID, body: AutoResult, user: dict = Depends(current_extension_user)):
    if body.state == "published" and not body.url:
        raise HTTPException(status_code=422, detail="Adresse de l'annonce manquante")
    now = _now()
    if body.trace:
        # Table à part : « réessayer » ou retirer la carte de la file n'efface pas le journal.
        try:
            await extension._rest("POST", "vinted_auto_traces", json={
                "user_id": user["sub"], "item_id": str(item_id), "state": body.state, "error": body.error, "events": body.trace})
        except Exception:
            logging.getLogger(__name__).warning("journal Vinted non enregistré", exc_info=True)
    # Bloqué avant le clic : la carte retourne en tête de file, rien n'est perdu.
    changes = ({"status": "queued", "claimed_at": None, "error": None} if body.state == "blocked"
               else {"status": body.state, "vinted_url": body.url, "error": body.error, "finished_at": _iso(now)})
    rows = await extension._rest("PATCH", "vinted_auto_items", params={
        "id": f"eq.{item_id}", "user_id": f"eq.{user['sub']}", "status": "eq.publishing"},
        json=changes, prefer="return=representation")
    if not rows:
        raise HTTPException(status_code=409, detail="Cette publication est déjà terminée")

    pause = None
    if body.state == "blocked":
        pause = body.error or "Vinted a bloqué l'accès ou t'a déconnecté sur l’ordinateur."
    elif body.state == "check":
        pause = "Une annonce est partie sans confirmation. Vérifie sur Vinted si elle est en ligne."
    elif body.state == "failed":
        failed = await extension._rest("GET", "vinted_auto_items", params={
            "user_id": f"eq.{user['sub']}", "status": "eq.failed", "claimed_at": f"gt.{_iso(now - timedelta(hours=6))}", "select": "id"})
        if len(failed or []) >= MAX_FAILURES:
            pause = f"{MAX_FAILURES} annonces n'ont pas pu être remplies ce soir. Le formulaire Vinted a peut-être changé."
    if pause:
        await _save_settings(user["sub"], {"enabled": False, "paused_reason": pause})
    return {"ok": True, "paused": bool(pause)}
