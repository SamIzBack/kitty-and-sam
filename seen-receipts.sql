-- Kitty & Sam v1.1 — message seen receipts (run once in SQL Editor).

alter table public.ks_members
  add column if not exists last_seen_at timestamptz;

create or replace function public.ks_member_json(m public.ks_members)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'name', m.name, 'mood', m.mood,
    'moodUpdatedAt', m.mood_updated_at, 'prefs', m.prefs,
    'lastSeenAt', m.last_seen_at);
$$;

create or replace function public.ks_mark_seen(p_secret text, p_member_id uuid)
returns timestamptz language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  at timestamptz;
begin
  update public.ks_members set last_seen_at = now()
   where space_id = s.id and id = p_member_id
  returning last_seen_at into at;
  if at is null then raise exception 'member not found'; end if;
  return at;
end;
$$;

grant execute on function public.ks_mark_seen(text, uuid) to anon, authenticated;
