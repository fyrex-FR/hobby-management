-- Rythme par compte : un vendeur pro peut dépasser 10 annonces par jour, dans la limite de daily_limit.
alter table vinted_auto_settings add column if not exists daily_limit int not null default 10;
alter table vinted_auto_settings drop constraint if exists vinted_auto_settings_daily_max_check;
alter table vinted_auto_settings add constraint vinted_auto_settings_daily_max_check
  check (daily_max >= 1 and daily_max <= daily_limit and daily_limit <= 80);
