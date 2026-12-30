"""Publication Vinted du soir.

L'app autorise des cartes (file), l'extension Scout du Mac vient les chercher
une par une à partir de 19 h. Le plafond du jour, l'heure et l'espacement sont
appliqués en base (fonction `vinted_auto_claim`), pas dans l'extension.
"""
from datetime import timedelta
from typing import Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator

from services.vinted_draft import build_draft, listing_price
from . import extension
from .auth import current_user
from .extension import VINTED_QUEUE_FIELDS, _iso, _now, canonical_vinted_url, current_extension_user

router = APIRouter(tags=["vinted-auto"])

ACTIVE = "in.(queued,publishing,check,failed)"
DEFAULTS = {"enabled": False, "daily_max": 10, "start_hour": 19, "paused_reason": None, "last_seen_at": None}
# Deux annonces ratées le même soir : le formulaire Vinted a sans doute changé, on arrête.
MAX_FAILURES = 2


async def _settings(user_id: str) -> dict:
    rows = await extension._rest("GET", "vinted_auto_settings", params={
        "user_id": f"eq.{user_id}", "select": ",".join(DEFAULTS), "limit": "1"})
    return rows[0] if rows else dict(DEFAULTS)


async def _save_settings(user_id: str, changes: dict) -> dict:
    rows = await extension._rest(
        "POST", "vinted_auto_settings", params={"on_conflict": "user_id"},
        json={"user_id": user_id, "updated_at": _iso(_now()), **changes},
        prefer="resolution=merge-duplicates,return=representation")
    return {k: rows[0].get(k) for k in DEFAULTS}


@router.get("/vinted-auto")
async def get_queue(user: dict = Depends(current_user)):
    fields = "id,card_id,status,position,vinted_url,error,claimed_at,finished_at,created_at"
    active = await extension._rest("GET", "vinted_auto_items", params={
        "user_id": f"eq.{user['sub']}", "status": ACTIVE, "select": fields, "order": "position.asc,created_at.asc"})
    published = await extension._rest("GET", "vinted_auto_items", params={
        "user_id": f"eq.{user['sub']}", "status": "eq.published", "select": fields, "order": "finished_at.desc", "limit": "60"})
    return {"settings": await _settings(user["sub"]), "items": active or [], "published": published or []}


class QueueAdd(BaseModel):
    card_ids: list[UUID] = Field(min_length=1, max_length=200)


@router.post("/vinted-auto/items", status_code=201)
async def add_items(body: QueueAdd, user: dict = Depends(current_user)):
    ids = list(dict.fromkeys(str(i) for i in body.card_ids))
    wanted = f"in.({','.join(ids)})"
    cards = await extension._rest("GET", "cards", params={
        "id": wanted, "user_id": f"eq.{user['sub']}", "status": "in.(collection,a_vendre)",
        "vinted_url": "is.null", "image_front_url": "not.is.null", "select": "id,price,vinted_price"}) or []
    already = await extension._rest("GET", "vinted_auto_items", params={
        "card_id": wanted, "user_id": f"eq.{user['sub']}", "status": ACTIVE, "select": "card_id"}) or []
    skip = {r["card_id"] for r in already}
    ok = {c["id"] for c in cards if (listing_price(c) or 0) > 0} - skip
    base = _now().timestamp()
    rows = [{"user_id": user["sub"], "card_id": cid, "position": base + n / 1000}
            for n, cid in enumerate(i for i in ids if i in ok)]
    if rows:
        await extension._rest("POST", "vinted_auto_items", json=rows, prefer="return=minimal")
    return {"added": len(rows), "skipped": len(ids) - len(rows)}


@router.delete("/vinted-auto/items/{item_id}", status_code=204)
async def remove_item(item_id: UUID, user: dict = Depends(current_user)):
    await extension._rest("DELETE", "vinted_auto_items", params={
        "id": f"eq.{item_id}", "user_id": f"eq.{user['sub']}", "status": "in.(queued,check,failed)"})


class ItemUpdate(BaseModel):
    action: Literal["first", "retry"]


@router.patch("/vinted-auto/items/{item_id}")
async def update_item(item_id: UUID, body: ItemUpdate, user: dict = Depends(current_user)):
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


class SettingsUpdate(BaseModel):
    enabled: Optional[bool] = None
    daily_max: Optional[int] = Field(default=None, ge=1, le=10)


@router.put("/vinted-auto/settings")
async def update_settings(body: SettingsUpdate, user: dict = Depends(current_user)):
    changes = body.model_dump(exclude_none=True)
    if body.enabled is not None:
        changes["paused_reason"] = None
    return await _save_settings(user["sub"], changes)


# ── Côté extension ──────────────────────────────────────────────────────────

@router.post("/extension/vinted-auto/claim")
async def claim(user: dict = Depends(current_extension_user)):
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
        "draft": build_draft(card),
    }}


class AutoResult(BaseModel):
    # failed : rien n'est parti ; check : clic fait, annonce non retrouvée ; blocked : Vinted refuse l'accès.
    state: Literal["published", "failed", "check", "blocked"]
    url: Optional[str] = Field(default=None, max_length=500)
    error: Optional[str] = Field(default=None, max_length=300)

    @field_validator("url")
    @classmethod
    def _url(cls, value: Optional[str]) -> Optional[str]:
        return canonical_vinted_url(value) if value else None


@router.post("/extension/vinted-auto/items/{item_id}/result")
async def report(item_id: UUID, body: AutoResult, user: dict = Depends(current_extension_user)):
    if body.state == "published" and not body.url:
        raise HTTPException(status_code=422, detail="Adresse de l'annonce manquante")
    now = _now()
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
        pause = body.error or "Vinted a bloqué l'accès ou t'a déconnecté sur le Mac."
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
