-- SILENTRA Security: Supabase-only persistence.
-- Safe for the shared database: every DDL statement is idempotent.

create table if not exists public.security_configs (
  guild_id bigint primary key,
  config jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.security_infractions (
  guild_id bigint not null,
  user_id bigint not null,
  window_start bigint not null default extract(epoch from now())::bigint,
  strikes integer not null default 0,
  last_infraction_at bigint not null default extract(epoch from now())::bigint,
  last_infraction_type text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (guild_id, user_id)
);

-- Earlier bootstrap SQL created these tables without the timestamp columns.
-- Make the migration repair those existing production tables as well.
alter table public.security_configs
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();

alter table public.security_infractions
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();

create index if not exists security_infractions_last_infraction_idx
  on public.security_infractions (guild_id, last_infraction_at desc);

create or replace function public.touch_security_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists security_configs_touch_updated_at on public.security_configs;
create trigger security_configs_touch_updated_at
before update on public.security_configs
for each row execute function public.touch_security_updated_at();

drop trigger if exists security_infractions_touch_updated_at on public.security_infractions;
create trigger security_infractions_touch_updated_at
before update on public.security_infractions
for each row execute function public.touch_security_updated_at();

notify pgrst, 'reload schema';

-- This app uses only server-side service-role access (web dashboard and Discord bot).
-- RLS stays enabled as defence in depth, while direct Data API access is removed.
do $$
declare
  item record;
begin
  for item in
    select schemaname, tablename
    from pg_tables
    where schemaname = 'public'
  loop
    execute format('alter table %I.%I enable row level security', item.schemaname, item.tablename);
    execute format('revoke all privileges on table %I.%I from public, anon, authenticated', item.schemaname, item.tablename);
    execute format('grant all privileges on table %I.%I to service_role', item.schemaname, item.tablename);
  end loop;

  for item in
    select sequence_schema, sequence_name
    from information_schema.sequences
    where sequence_schema = 'public'
  loop
    execute format('revoke all privileges on sequence %I.%I from public, anon, authenticated', item.sequence_schema, item.sequence_name);
    execute format('grant usage, select, update on sequence %I.%I to service_role', item.sequence_schema, item.sequence_name);
  end loop;
end;
$$;

alter default privileges for role postgres in schema public
  revoke all on tables from public, anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on sequences from public, anon, authenticated;
alter default privileges for role postgres in schema public
  grant all on tables to service_role;
alter default privileges for role postgres in schema public
  grant usage, select, update on sequences to service_role;

alter function public.touch_security_updated_at() set search_path = pg_catalog;
revoke all on function public.touch_security_updated_at() from public, anon, authenticated;
revoke all on function public.touch_ticket_updated_at() from public, anon, authenticated;

do $$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    execute 'revoke all on function public.rls_auto_enable() from public, anon, authenticated';
  end if;
end;
$$;
