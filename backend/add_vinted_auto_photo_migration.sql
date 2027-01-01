-- 3e photo des annonces Vinted, envoyée par le compte. NULL ou texte vide = aucune.
alter table vinted_auto_settings add column if not exists extra_image_url text;
