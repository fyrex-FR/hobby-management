import asyncio
import unittest
from unittest import mock

from routers import extension, vinted_auto


class SaveSettingsTest(unittest.TestCase):
    def test_existing_row_is_patched_not_upserted(self):
        """Un upsert au-dessus de 10 par jour violait la contrainte sur la ligne proposée."""
        rest = mock.AsyncMock(return_value=[{"daily_max": 20}])
        with mock.patch.object(extension, "_rest", rest):
            asyncio.run(vinted_auto._save_settings("u", {"daily_max": 20}))
        self.assertEqual([c.args[0] for c in rest.await_args_list], ["PATCH"])
