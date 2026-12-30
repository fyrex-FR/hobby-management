-- Historique des prix : ce que valait la carte avant la proposition appliquée.
alter table pricing_runs add column if not exists old_price numeric;
alter table pricing_runs add column if not exists old_vinted_price numeric;
