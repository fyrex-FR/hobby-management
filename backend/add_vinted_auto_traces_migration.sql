-- Journal des publications Vinted (diagnostic). Lu seulement par le serveur.
create table if not exists vinted_auto_traces (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  item_id uuid not null,
  state text not null,
  error text,
  events jsonb not null,
  created_at timestamptz not null default now()
);
alter table vinted_auto_traces enable row level security;
revoke all on vinted_auto_traces from anon, authenticated;
