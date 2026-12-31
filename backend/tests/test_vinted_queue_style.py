import asyncio
import unittest
from unittest import mock

from routers import extension


class QueueStyleTest(unittest.TestCase):
    def test_style_is_read_once(self):
        """Une lecture par carte dépassait le délai de Cloudflare (524) sur les grosses collections."""
        cards = [{"id": str(i), "status": "a_vendre", "player": "X"} for i in range(50)]
        rest = mock.AsyncMock(side_effect=lambda method, table, **kw: cards if table == "cards" else [])
        with mock.patch.object(extension, "_rest", rest):
            out = asyncio.run(extension.vinted_queue({"sub": "u"}))
        self.assertEqual((len(out), rest.await_count), (50, 2))
