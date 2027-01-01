-- 3e photo des annonces Vinted : NULL = celle réglée pour eBay, texte vide = aucune.
alter table vinted_auto_settings add column if not exists extra_image_url text;
