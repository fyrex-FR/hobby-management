-- Vinted 19 h pour d'autres comptes : accès, modèle de description et préfixe des hashtags.
alter table vinted_auto_settings add column if not exists allowed boolean not null default false;
alter table vinted_auto_settings add column if not exists description_template text;
alter table vinted_auto_settings add column if not exists hashtag_prefix text;
update vinted_auto_settings set hashtag_prefix = 'fyrex'
  where user_id = (select id from auth.users where email = 'xavier.andrieux@gmail.com');
