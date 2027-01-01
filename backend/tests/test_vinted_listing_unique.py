import asyncio
import unittest
from unittest import mock

from fastapi import HTTPException

from routers import extension

URL = "https://www.vinted.fr/items/123"


class ListingUniqueTest(unittest.TestCase):
    def attach(self, others):
        async def rest(method, table, *, params=None, **kw):
            if method == "GET":
                return others if "vinted_url" in params else [{"id": "c1"}]
            return [{"id": "c1"}]
        with mock.patch.object(extension, "_rest", rest):
            return asyncio.run(extension.attach_vinted_listing("c1", extension.VintedListingAttach(url=URL), {"sub": "u"}))

    def test_listing_of_another_card_is_refused(self):
        with self.assertRaises(HTTPException) as refused:
            self.attach([{"vinted_url": URL + "-kessler"}])
        self.assertEqual(refused.exception.status_code, 409)

    def test_longer_id_is_not_the_same_listing(self):
        self.assertEqual(self.attach([{"vinted_url": URL + "4"}])["vinted_url"], URL)
