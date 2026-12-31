import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


class ScoutZipTest(unittest.TestCase):
    def test_zip_matches_the_extension(self):
        """Le zip servi doit suivre le dossier extension/ : le refaire à chaque changement."""
        with zipfile.ZipFile(ROOT / "backend/assets/scout.zip") as z:
            for name in z.namelist():
                self.assertEqual(z.read(name), (ROOT / "extension" / name.removeprefix("scout/")).read_bytes(), name)
