from unittest import mock
from fastapi import HTTPException
import asyncio
import unittest
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import extension, vinted_auto

USER = "user-1"
C1, C2, C3, C4 = (str(uuid4()) for _ in range(4))
URL = "https://www.vinted.fr/items/123456-carte"


def _match(row, params):
    for key, cond in params.items():
        if key in ("select", "order", "limit", "on_conflict"):
            continue
        op, _, val = cond.partition(".")
        have = row.get(key)
        if op == "eq" and str(have) != val: return False
        if op == "in" and str(have) not in val[1:-1].split(","): return False
        if op == "gt" and not (have and have > val): return False
        if cond == "is.true" and have is not True: return False
        if cond == "is.null" and have is not None: return False
        if cond == "not.is.null" and have is None: return False
    return True


class VintedAutoTest(unittest.TestCase):
    def setUp(self):
        base = {"user_id": USER, "status": "a_vendre", "image_front_url": "https://i/1.jpg", "price": 5, "vinted_price": None, "vinted_url": None}
        self.db = {
            "cards": [{**base, "id": C1, "player": "A"}, {**base, "id": C2, "price": None}, {**base, "id": C3, "vinted_url": URL}, {**base, "id": C4, "user_id": "autre"}],
            "vinted_auto_items": [], "vinted_auto_settings": [],
        }
        self.claim = {"state": "wait"}

        async def fake_rest(method, table, *, params=None, json=None, prefer=None):
            if table.startswith("rpc/"):
                return self.claim
            rows = self.db.setdefault(table, [])
            if method == "POST":
                new = json if isinstance(json, list) else [json]
                if table == "vinted_auto_settings":
                    if not rows: rows.append(dict(vinted_auto.DEFAULTS))
                    rows[0].update(json)
                    return rows
                for r in new: rows.append({"id": str(uuid4()), "status": "queued", **r})
                return new
            hit = [r for r in rows if _match(r, params)]
            if method == "PATCH":
                for r in hit: r.update(json)
            if method == "DELETE":
                self.db[table] = [r for r in rows if r not in hit]
            return hit

        saved = extension._rest
        extension._rest = fake_rest
        self.addCleanup(lambda: setattr(extension, "_rest", saved))
        app = FastAPI()
        app.include_router(vinted_auto.router, prefix="/api")
        app.dependency_overrides[extension.current_extension_user] = lambda: {"sub": USER}
        app.dependency_overrides[vinted_auto.require_soir] = lambda: {"sub": USER}
        self.http = TestClient(app)

    def _publishing(self):
        item = {"id": str(uuid4()), "user_id": USER, "card_id": C1, "status": "publishing", "claimed_at": extension._iso(extension._now())}
        self.db["vinted_auto_items"].append(item)
        return item

    def _report(self, item, **body):
        return self.http.post(f"/api/extension/vinted-auto/items/{item['id']}/result", json=body)

    def test_confirming_a_version_renames_and_keeps_old_price(self):
        run = str(uuid4())
        self.db["cards"][0]["parallel_name"] = "Silver"
        self.db["pricing_runs"] = [{"id": run, "user_id": USER, "card_id": C1, "model": "ebay-check", "status": "pending",
                                    "proposed_price": 9, "kept": [{"parallel": "Red Ice", "old_parallel": "Silver"}]}]
        self.assertEqual(self.http.get("/api/vinted-auto/checks").json()[0]["proposed"], "Red Ice")
        self.assertEqual(self.http.post(f"/api/vinted-auto/checks/{run}", json={"ok": True}).status_code, 204)
        card, row = self.db["cards"][0], self.db["pricing_runs"][0]
        self.assertEqual((card["parallel_name"], card["price"], row["old_price"], row["status"]), ("Red Ice", 9, 5, "accepted"))
        self.assertEqual(self.http.post(f"/api/vinted-auto/checks/{run}", json={"ok": True}).status_code, 409)

    def test_checks_hide_listed_cards_and_no_op_proposals(self):
        self.db["cards"][0]["parallel_name"] = "Silver"
        row = {"id": str(uuid4()), "user_id": USER, "card_id": C1, "model": "ebay-check", "status": "pending",
               "proposed_price": 5, "kept": [{"parallel": "Silver Prizm", "old_parallel": "Silver"}]}
        self.db["pricing_runs"] = [row]
        self.assertEqual(self.http.get("/api/vinted-auto/checks").json(), [])
        row["proposed_price"] = 9
        self.assertEqual(len(self.http.get("/api/vinted-auto/checks").json()), 1)
        self.db["cards"][0]["vinted_url"] = "https://www.vinted.fr/items/1"
        self.assertEqual(self.http.get("/api/vinted-auto/checks").json(), [])

    def test_refusing_a_version_changes_nothing(self):
        run = str(uuid4())
        self.db["pricing_runs"] = [{"id": run, "user_id": USER, "card_id": C1, "model": "ebay-check", "status": "pending", "kept": [{}]}]
        self.assertEqual(self.http.post(f"/api/vinted-auto/checks/{run}", json={"ok": False}).status_code, 204)
        self.assertEqual((self.db["cards"][0]["price"], self.db["pricing_runs"][0]["status"]), (5, "rejected"))

    def test_access_is_owner_or_opened_account(self):
        other = {"sub": USER, "email": "pote@example.com"}
        with self.assertRaises(HTTPException) as refused:
            asyncio.run(vinted_auto.require_soir(other))
        self.assertEqual(refused.exception.status_code, 403)
        self.db["vinted_auto_settings"] = [{"user_id": USER, "allowed": False}]
        with self.assertRaises(HTTPException):
            asyncio.run(vinted_auto.require_soir(other))
        self.db["vinted_auto_settings"] = [{"user_id": USER, "allowed": True}]
        self.assertEqual(asyncio.run(vinted_auto.require_soir(other)), other)

    def test_pace_is_capped_per_account(self):
        put = lambda body: self.http.put("/api/vinted-auto/settings", json=body).status_code
        self.assertEqual(put({"daily_max": 20}), 422)
        self.db["vinted_auto_settings"] = [{"user_id": USER, "daily_limit": 50, "enabled": False, "daily_max": 10,
                                            "start_hour": 19, "paused_reason": None, "last_seen_at": None}]
        with mock.patch.object(vinted_auto, "_save_settings", mock.AsyncMock(return_value={})) as save:
            self.assertEqual(put({"daily_max": 20, "start_hour": 9}), 200)
        save.assert_called_once_with(USER, {"daily_max": 20, "start_hour": 9})

    def test_slots_drive_total_and_first_hour(self):
        self.db["vinted_auto_settings"] = [{"user_id": USER, "daily_limit": 20}]
        put = lambda slots: self.http.put("/api/vinted-auto/settings", json={"slots": slots}).status_code
        self.assertEqual(put([{"hour": 14, "count": 15}, {"hour": 18, "count": 15}]), 422)
        self.assertEqual(put([{"hour": 14, "count": 1}, {"hour": 14, "count": 1}]), 422)
        with mock.patch.object(vinted_auto, "_save_settings", mock.AsyncMock(return_value={})) as save:
            self.assertEqual(put([{"hour": 18, "count": 4}, {"hour": 14, "count": 5}]), 200)
        save.assert_called_once_with(USER, {"daily_max": 9, "start_hour": 14, "slots": [{"hour": 14, "count": 5}, {"hour": 18, "count": 4}]})

    def test_extra_photo_is_only_the_one_uploaded(self):
        url = "https://images.cardvaults.app/u/vinted-extra.jpg"
        self.db["ebay_seller_settings"] = [{"user_id": USER, "extra_image_url": "https://images.cardvaults.app/u/ebay.jpg"}]
        self.assertIsNone(asyncio.run(extension.extra_image_url(USER)))
        self.db["vinted_auto_settings"] = [{"user_id": USER, "extra_image_url": url}]
        self.assertEqual(asyncio.run(extension.extra_image_url(USER)), url)

    def test_claim_records_scout_version(self):
        self.db["vinted_auto_settings"] = [{"user_id": USER}]
        with mock.patch.object(extension, "_rest", mock.AsyncMock(side_effect=[[], {"state": "empty"}])) as rest:
            asyncio.run(vinted_auto.claim(v="2.14.6", user={"sub": USER}))
        self.assertEqual(rest.await_args_list[0].kwargs["json"], {"scout_version": "2.14.6"})
        self.assertRegex(vinted_auto.latest_scout(), r"^\d+\.\d+\.\d+$")

    def test_report_keeps_the_trace(self):
        rest = mock.AsyncMock(return_value=[{"id": "x"}])
        with mock.patch.object(extension, "_rest", rest), mock.patch.object(vinted_auto, "_save_settings", mock.AsyncMock()):
            body = vinted_auto.AutoResult(state="check", trace=[{"step": "clic"}])
            asyncio.run(vinted_auto.report("00000000-0000-0000-0000-000000000001", body, {"sub": USER}))
        self.assertEqual(rest.await_args_list[0].args[1], "vinted_auto_traces")

    def test_only_publishable_cards_enter_once(self):
        ids = [C1, C2, C3, C4]
        self.assertEqual(self.http.post("/api/vinted-auto/items", json={"card_ids": ids}).json(), {"added": 1, "skipped": 3})
        self.assertEqual(self.http.post("/api/vinted-auto/items", json={"card_ids": ids}).json()["added"], 0)
        queue = self.http.get("/api/vinted-auto").json()
        self.assertEqual([i["card_id"] for i in queue["items"]], [C1])
        self.assertFalse(queue["settings"]["enabled"])

    def test_cards_ready_plus_already_queued(self):
        self.db["vinted_auto_items"] = [{"user_id": USER, "card_id": C3, "status": "published"}]
        cards = {c["id"]: c for c in self.http.get("/api/vinted-auto/cards").json()}
        self.assertEqual({i: c["publishable"] for i, c in cards.items()}, {C1: True, C3: False})
        self.assertEqual((cards[C1]["title"], cards[C1]["price"]), ("A", 5))

    def test_thumbnail_is_small(self):
        import io
        from PIL import Image
        big = io.BytesIO()
        Image.effect_noise((1050, 1400), 40).convert("RGB").save(big, "JPEG", quality=90)
        small = Image.open(io.BytesIO(vinted_auto._shrink(big.getvalue())))
        self.assertEqual(small.size, (480, 640))
        for ok in (f"{C1}/{C2}_front.jpg", f"{C1}/imports/{C2}/{C3}_back.jpg"):
            self.assertRegex(ok, vinted_auto.PHOTO_PATH)
        for bad in (f"{C1}/x.svg", "pas-un-id/x.jpg", f"{C1}/autre/x.jpg", f"{C1}/imports/{C2}/..%2Fx.jpg"):
            self.assertEqual(self.http.get(f"/api/vinted-auto/thumb/{bad}").status_code, 422)

    def test_only_xavier(self):
        from routers import admin
        app = FastAPI()
        app.include_router(vinted_auto.router, prefix="/api")
        app.dependency_overrides[admin.current_user] = lambda: {"sub": "x", "email": "autre@example.com"}
        self.assertEqual(TestClient(app).get("/api/vinted-auto").status_code, 403)

    def test_hundreds_of_cards_at_once(self):
        ids = [str(uuid4()) for _ in range(250)]
        self.db["cards"] = [{**self.db["cards"][0], "id": i} for i in ids]
        self.assertEqual(self.http.post("/api/vinted-auto/items", json={"card_ids": ids}).json(), {"added": 250, "skipped": 0})
        self.assertEqual([i["card_id"] for i in sorted(self.db["vinted_auto_items"], key=lambda i: i["position"])], ids)
        self.db["vinted_auto_items"][0]["status"] = "publishing"
        self.assertEqual(self.http.delete("/api/vinted-auto/items").status_code, 204)
        self.assertEqual([i["status"] for i in self.db["vinted_auto_items"]], ["publishing"])

    def test_remove_a_whole_team(self):
        ids = [str(uuid4()) for _ in range(150)]
        self.db["vinted_auto_items"] = [{"id": i, "user_id": USER, "card_id": i, "status": "queued"} for i in ids]
        self.db["vinted_auto_items"][0]["status"] = "publishing"
        self.assertEqual(self.http.post("/api/vinted-auto/items/remove", json={"card_ids": ids[:120]}).status_code, 204)
        self.assertEqual([i["id"] for i in self.db["vinted_auto_items"]], ids[:1] + ids[120:])

    def test_never_more_than_ten_a_day(self):
        self.assertEqual(self.http.put("/api/vinted-auto/settings", json={"daily_max": 11}).status_code, 422)
        self.assertEqual(self.http.put("/api/vinted-auto/settings", json={"daily_max": 4}).json()["daily_max"], 4)

    def test_claim_returns_draft(self):
        self.assertEqual(self.http.post("/api/extension/vinted-auto/claim").json(), {"state": "wait", "job": None})
        self.claim = {"state": "job", "item_id": "i1", "card_id": C1}
        job = self.http.post("/api/extension/vinted-auto/claim").json()["job"]
        self.assertEqual((job["card_id"], job["draft"]["price"]), (C1, 5))

    def test_published(self):
        item = self._publishing()
        self.assertEqual(self._report(item, state="published").status_code, 422)
        self.assertEqual(self._report(item, state="published", url=URL + "?x=1").json(), {"ok": True, "paused": False})
        self.assertEqual((item["status"], item["vinted_url"]), ("published", URL))
        self.assertEqual(self._report(item, state="failed").status_code, 409)

    def test_unconfirmed_pauses_and_is_not_requeued(self):
        item = self._publishing()
        self.assertTrue(self._report(item, state="check").json()["paused"])
        self.assertEqual(item["status"], "check")
        self.assertFalse(self.db["vinted_auto_settings"][0]["enabled"])

    def test_blocked_keeps_the_card_and_pauses(self):
        item = self._publishing()
        self.assertTrue(self._report(item, state="blocked", error="Déconnecté").json()["paused"])
        self.assertEqual(item["status"], "queued")
        self.assertEqual(self.db["vinted_auto_settings"][0]["paused_reason"], "Déconnecté")
        self.assertIsNone(self.http.put("/api/vinted-auto/settings", json={"enabled": True}).json()["paused_reason"])

    def test_second_failure_pauses(self):
        self.assertFalse(self._report(self._publishing(), state="failed", error="Photos").json()["paused"])
        self.assertTrue(self._report(self._publishing(), state="failed", error="Photos").json()["paused"])

    def test_first_and_retry_and_remove(self):
        self.db["vinted_auto_items"] = [
            {"id": str(uuid4()), "user_id": USER, "card_id": C1, "status": "queued", "position": 5.0},
            {"id": str(uuid4()), "user_id": USER, "card_id": C2, "status": "queued", "position": 9.0},
            {"id": str(uuid4()), "user_id": USER, "card_id": C3, "status": "publishing", "position": 1.0},
        ]
        a, b, busy = self.db["vinted_auto_items"]
        self.assertEqual(self.http.patch(f"/api/vinted-auto/items/{b['id']}", json={"action": "first"}).status_code, 200)
        self.assertLess(b["position"], a["position"])
        self.assertEqual(self.http.patch(f"/api/vinted-auto/items/{busy['id']}", json={"action": "retry"}).status_code, 409)
        self.http.delete(f"/api/vinted-auto/items/{busy['id']}")
        self.http.delete(f"/api/vinted-auto/items/{a['id']}")
        self.assertEqual([i["card_id"] for i in self.db["vinted_auto_items"]], [C2, C3])


if __name__ == "__main__":
    unittest.main()
