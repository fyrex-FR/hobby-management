"""Texte d'une annonce Vinted pour une carte.

Même règles que `frontend/src/lib/vintedDraft.ts` et `vintedHashtags.ts`
(titre, description, hashtags #fyrex_…) : l'extension prend ce texte tel
quel, l'app web garde sa copie pour l'ouverture manuelle d'une seule carte.
"""
import re
import unicodedata
from typing import Optional

NBA_TEAM_SLUGS = {
    "atlanta hawks": "hawks",
    "boston celtics": "celtics",
    "brooklyn nets": "nets",
    "charlotte hornets": "hornets",
    "chicago bulls": "bulls",
    "cleveland cavaliers": "cavaliers",
    "dallas mavericks": "mavericks",
    "denver nuggets": "nuggets",
    "detroit pistons": "pistons",
    "golden state warriors": "warriors",
    "houston rockets": "rockets",
    "indiana pacers": "pacers",
    "la clippers": "clippers",
    "los angeles clippers": "clippers",
    "los angeles lakers": "lakers",
    "memphis grizzlies": "grizzlies",
    "miami heat": "heat",
    "milwaukee bucks": "bucks",
    "minnesota timberwolves": "timberwolves",
    "new orleans pelicans": "pelicans",
    "new york knicks": "knicks",
    "oklahoma city thunder": "thunder",
    "orlando magic": "magic",
    "philadelphia 76ers": "76ers",
    "phoenix suns": "suns",
    "portland trail blazers": "trailblazers",
    "sacramento kings": "kings",
    "san antonio spurs": "spurs",
    "toronto raptors": "raptors",
    "utah jazz": "jazz",
    "washington wizards": "wizards",
}

HASHTAG_INTRO = "Mes autres cartes :"


def _strip_accents(value: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", value) if not unicodedata.combining(c))


def normalize_hashtag(value: Optional[str]) -> str:
    return re.sub(r"[^a-z0-9]", "", _strip_accents(value or "").lower())


def _team_slug(team: Optional[str]) -> str:
    normalized = re.sub(r"[^a-z0-9]+", " ", _strip_accents(team or "").lower()).strip()
    return NBA_TEAM_SLUGS.get(normalized) or normalize_hashtag(team)


def build_hashtags(player: Optional[str] = None, team: Optional[str] = None, series: Optional[str] = None,
                   prefix: str = "fyrex") -> list[str]:
    slugs = [s for s in (normalize_hashtag(player), _team_slug(team), normalize_hashtag(series)) if s]
    return [f"#{prefix}_{s}" for s in dict.fromkeys(slugs)]


def add_hashtags(description: str, player=None, team=None, series=None, prefix: str = "fyrex") -> str:
    tags = build_hashtags(player, team, series, prefix) if prefix else []
    if not tags:
        return description
    return "\n".join([description, "", HASHTAG_INTRO, " ".join(tags)])


def listing_price(card: dict) -> Optional[float]:
    value = card.get("vinted_price")
    if value is None:
        value = card.get("price")
    return float(value) if value is not None else None


def _product(card: dict) -> str:
    """« Panini Mosaic » ; le set contient parfois déjà la marque (« Topps Chrome »)."""
    brand, set_name = (card.get("brand") or "").strip(), (card.get("set_name") or "").strip()
    if brand and set_name.lower().startswith(brand.lower()):
        rest = set_name[len(brand):].strip()
        # « Topps Topps Chrome » en base : une seule fois la marque.
        return rest if rest.lower().startswith(brand.lower()) else set_name
    return " ".join(v for v in (brand, set_name) if v)


def _card_number(value: Optional[str]) -> str:
    number = re.sub(r"^(?:no\.?\s+|n°\s*|#\s*)", "", (value or "").strip(), flags=re.I)
    return f"#{number}" if number else ""


def render_template(template: str, values: dict) -> str:
    """Remplace les {variables}. Une ligne dont toutes les variables sont vides disparaît."""
    out = []
    for line in template.splitlines():
        names = [n for n in re.findall(r"\{(\w+)\}", line) if n in values]
        if names and not any(values[n] for n in names):
            continue
        # Un hashtag dont la variable est vide (« #moi_ ») n'a pas de sens.
        for name in names:
            if not values[name]:
                line = re.sub(r"#\w*\{" + name + r"\}", "", line)
        line = re.sub(r"\{(\w+)\}", lambda m: str(values.get(m[1], m[0]) or ""), line)
        out.append(re.sub(r"  +", " ", line).strip(" ,"))
    return "\n".join(out).strip()


def build_draft(card: dict, template: Optional[str] = None, prefix: Optional[str] = "fyrex") -> dict:
    parallel = card.get("parallel_name")
    if parallel == "Base":
        parallel = None
    product = _product(card)
    title = " ".join(str(v) for v in (
        card.get("player"), card.get("year"), product, card.get("insert_name"), parallel, card.get("numbered"),
    ) if v)
    team = card.get("team")
    if team and team.upper().startswith("NIL"):
        team = None
    lines = [
        ", ".join(v for v in (card.get("player"), team) if v),
        " ".join(v for v in (product, card.get("year")) if v),
        f"Insert : {card['insert_name']}" if card.get("insert_name") else None,
        f"Version : {parallel}" if parallel else None,
        f"Carte {_card_number(card['card_number'])}" if card.get("card_number") else None,
        f"Numérotée {card['numbered']}" if card.get("numbered") else None,
        "Rookie card" if card.get("is_rookie") else None,
        f"Gradée {card['grading_company']} {card['grading_grade']}" if card.get("grading_company") and card.get("grading_grade") else None,
        f"État : {card['condition_notes']}" if card.get("condition_notes") else None,
    ]
    series = card.get("set_name") or card.get("brand")
    if template:
        graded = card.get("grading_company") and card.get("grading_grade")
        description = render_template(template, {
            "joueur": card.get("player"), "equipe": team, "produit": product, "annee": card.get("year"),
            "insert": card.get("insert_name"), "version": parallel, "numero": _card_number(card.get("card_number")),
            "tirage": card.get("numbered"), "rookie": "Rookie card" if card.get("is_rookie") else None,
            "grade": f"{card['grading_company']} {card['grading_grade']}" if graded else None,
            "etat": card.get("condition_notes"), "joueur_tag": normalize_hashtag(card.get("player")),
            "equipe_tag": _team_slug(card.get("team")), "serie_tag": normalize_hashtag(series),
        })
    else:
        description = add_hashtags("\n".join(l for l in lines if l), player=card.get("player"),
                                   team=card.get("team"), series=series, prefix=prefix)
    return {"title": title, "description": description, "price": listing_price(card) or 0, "brand": card.get("brand") or ""}


def ebay_sold_query(card: dict) -> str:
    """Recherche eBay des ventes, comme le bouton « eBay Sold » de la fiche carte
    (frontend CardDetail.buildPriceSearchText)."""
    number = (card.get("card_number") or "").strip()
    if number and not number.startswith("#"):
        number = f"#{number}"
    parts = (
        card.get("player"), card.get("year"), card.get("set_name") or card.get("brand"), number or None,
        card.get("insert_name"), card.get("parallel_name"), card.get("numbered"),
    )
    return " ".join(" ".join(str(p) for p in parts if p).split())
