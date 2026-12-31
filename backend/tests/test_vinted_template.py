import unittest

from services.vinted_draft import build_draft

CARD = {"player": "Devin Booker", "team": "Phoenix Suns", "set_name": "Hoops", "brand": "Panini", "parallel_name": "Base"}


class TemplateTest(unittest.TestCase):
    def test_template_drops_empty_lines_and_tags(self):
        text = build_draft(CARD, template="{joueur}\nVersion : {version}\n#moi_{joueur_tag} #moi_{serie_tag} #moi_{insert}")["description"]
        self.assertEqual(text, "Devin Booker\n#moi_devinbooker #moi_hoops")

    def test_no_prefix_means_no_hashtags(self):
        self.assertNotIn("#", build_draft(CARD, prefix=None)["description"])
        self.assertIn("#fyrex_devinbooker", build_draft(CARD)["description"])
