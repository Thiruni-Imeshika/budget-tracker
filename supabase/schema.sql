create table if not exists public.budget_data (
  user_id uuid primary key references auth.users (id) on delete cascade,
  state jsonb not null check (jsonb_typeof(state) = 'object'),
  version bigint not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.budget_data enable row level security;

drop policy if exists "Users can read their own budget data" on public.budget_data;
create policy "Users can read their own budget data"
  on public.budget_data for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can insert their own budget data" on public.budget_data;
create policy "Users can insert their own budget data"
  on public.budget_data for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own budget data" on public.budget_data;
create policy "Users can update their own budget data"
  on public.budget_data for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

grant select, insert, update on public.budget_data to authenticated;

create or replace function public.save_budget_state(
  p_state jsonb,
  p_expected_version bigint
)
returns bigint
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  saved_version bigint;
begin
  if auth.uid() is null then
    raise exception 'Sign in is required to save budget data.';
  end if;

  if p_state is null or jsonb_typeof(p_state) <> 'object' then
    raise exception 'Budget data must be a JSON object.';
  end if;

  insert into public.budget_data (user_id, state, version)
  values (auth.uid(), p_state, 1)
  on conflict (user_id) do update
    set state = excluded.state,
        version = public.budget_data.version + 1,
        updated_at = now()
    where public.budget_data.version = p_expected_version
  returning version into saved_version;

  return saved_version;
end;
$$;

revoke all on function public.save_budget_state(jsonb, bigint) from public, anon;
grant execute on function public.save_budget_state(jsonb, bigint) to authenticated;
