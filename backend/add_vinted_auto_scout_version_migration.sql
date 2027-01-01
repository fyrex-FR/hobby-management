-- Version de Scout installée chez chacun, annoncée à chaque passage (NULL = trop ancienne pour le dire).
alter table vinted_auto_settings add column if not exists scout_version text;
