-- Kitty & Sam — Supabase schema.
-- Run this once in the Supabase dashboard SQL editor (see SETUP-GUIDE.md).
-- Safe to re-run: tables use IF NOT EXISTS and functions are replaced.
--
-- Access model, in plain English:
--   * Every table has Row Level Security ON and NO direct policies, so the
--     public (publishable) key cannot read or write any table directly.
--   * All access goes through the ks_* functions below. Each one demands
--     the space's long random secret (64 hex characters) before it will
--     read or change anything.
--   * The short pairing code is only a one-time key to fetch that secret
--     when the second phone joins. It burns after use and expires in
--     7 days if unused.
--   * Live updates use a Realtime broadcast channel whose name contains
--     the secret, so only the two paired phones can find it.
-- Honest limit: anyone who somehow obtained the secret (e.g. from an
-- unlocked phone) could read the space. There are no accounts/passwords —
-- the secret on each phone IS the key. See SETUP-GUIDE.md "Privacy".

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- tables
create table if not exists public.ks_spaces (
  id uuid primary key default gen_random_uuid(),
  secret text not null unique,
  pairing_code text unique,
  pairing_expires_at timestamptz,
  code_created_by uuid,
  created_at timestamptz not null default now()
);

create table if not exists public.ks_members (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.ks_spaces(id) on delete cascade,
  name text not null default 'Partner',
  mood text,
  mood_updated_at timestamptz,
  prefs jsonb not null default '{"love":true,"chat":true,"mood":true,"todo":true,"doodle":true}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.ks_messages (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.ks_spaces(id) on delete cascade,
  sender_id uuid not null,
  kind text not null check (kind in ('chat', 'love')),
  love_kind text check (love_kind in ('hug', 'kiss', 'heart')),
  body text check (body is null or char_length(body) <= 1000),
  created_at timestamptz not null default now()
);

create table if not exists public.ks_todos (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.ks_spaces(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  done boolean not null default false,
  created_by uuid not null,
  done_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.ks_strokes (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.ks_spaces(id) on delete cascade,
  author_id uuid not null,
  group_id uuid,
  color text not null default '#5f4491',
  width double precision not null default 0.012,
  erase boolean not null default false,
  points jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists public.ks_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.ks_spaces(id) on delete cascade,
  member_id uuid not null,
  endpoint text not null unique,
  keys jsonb not null default '{}'::jsonb,
  prefs jsonb not null default '{"love":true,"chat":true,"mood":true,"todo":true,"doodle":true}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists ks_members_space_idx on public.ks_members(space_id);
create index if not exists ks_messages_space_idx on public.ks_messages(space_id, created_at);
create index if not exists ks_todos_space_idx on public.ks_todos(space_id, created_at);
create index if not exists ks_strokes_space_idx on public.ks_strokes(space_id, created_at);
create index if not exists ks_push_space_idx on public.ks_push_subscriptions(space_id);

-- RLS on, no policies: direct table access with the publishable key is denied.
alter table public.ks_spaces enable row level security;
alter table public.ks_members enable row level security;
alter table public.ks_messages enable row level security;
alter table public.ks_todos enable row level security;
alter table public.ks_strokes enable row level security;
alter table public.ks_push_subscriptions enable row level security;

-- ---------------------------------------------------------------- helpers
create or replace function public.ks_new_secret()
returns text language sql volatile as $$
  select replace(gen_random_uuid()::text, '-', '') ||
         replace(gen_random_uuid()::text, '-', '');
$$;

create or replace function public.ks_new_code()
returns text language plpgsql volatile as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  code text;
  i int;
begin
  loop
    code := '';
    for i in 1..6 loop
      code := code || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
    end loop;
    exit when not exists (select 1 from public.ks_spaces where pairing_code = code);
  end loop;
  return code;
end;
$$;

create or replace function public.ks_space_by_secret(p_secret text)
returns public.ks_spaces
language plpgsql stable security definer set search_path = public as $$
declare s public.ks_spaces;
begin
  select * into s from public.ks_spaces where secret = p_secret;
  if not found then
    raise exception 'space not found';
  end if;
  return s;
end;
$$;

create or replace function public.ks_member_json(m public.ks_members)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'name', m.name, 'mood', m.mood,
    'moodUpdatedAt', m.mood_updated_at, 'prefs', m.prefs);
$$;

create or replace function public.ks_message_json(m public.ks_messages)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'senderId', m.sender_id, 'kind', m.kind,
    'loveKind', m.love_kind, 'body', m.body, 'createdAt', m.created_at);
$$;

create or replace function public.ks_todo_json(t public.ks_todos)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', t.id, 'title', t.title, 'done', t.done,
    'createdBy', t.created_by, 'doneBy', t.done_by,
    'createdAt', t.created_at, 'updatedAt', t.updated_at);
$$;

create or replace function public.ks_stroke_json(s public.ks_strokes)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', s.id, 'authorId', s.author_id, 'groupId', s.group_id,
    'color', s.color, 'width', s.width, 'erase', s.erase,
    'points', s.points, 'createdAt', s.created_at);
$$;

create or replace function public.ks_state_json(p_space_id uuid, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare result jsonb;
begin
  select jsonb_build_object(
    'members', coalesce((select jsonb_agg(public.ks_member_json(m) order by m.created_at)
                          from public.ks_members m where m.space_id = p_space_id), '[]'::jsonb),
    'messages', coalesce((select jsonb_agg(public.ks_message_json(x) order by x.created_at)
                           from (select * from public.ks_messages
                                  where space_id = p_space_id
                                    and (p_since is null or created_at > p_since)
                                  order by created_at desc limit 500) x), '[]'::jsonb),
    'todos', coalesce((select jsonb_agg(public.ks_todo_json(t) order by t.created_at)
                        from public.ks_todos t
                        where t.space_id = p_space_id
                          and (p_since is null or t.updated_at > p_since)), '[]'::jsonb),
    'strokes', coalesce((select jsonb_agg(public.ks_stroke_json(x) order by x.created_at)
                          from (select * from public.ks_strokes
                                 where space_id = p_space_id
                                   and (p_since is null or created_at > p_since)
                                 order by created_at desc limit 3000) x), '[]'::jsonb),
    'pairing_code', (select pairing_code from public.ks_spaces where id = p_space_id)
  ) into result;
  return result;
end;
$$;

-- ---------------------------------------------------------------- pairing
create or replace function public.ks_create_space(p_name text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces;
  m public.ks_members;
begin
  insert into public.ks_spaces (secret, pairing_code, pairing_expires_at)
  values (public.ks_new_secret(), public.ks_new_code(), now() + interval '7 days')
  returning * into s;
  insert into public.ks_members (space_id, name)
  values (s.id, coalesce(nullif(trim(p_name), ''), 'Sam'))
  returning * into m;
  update public.ks_spaces set code_created_by = m.id where id = s.id;
  return jsonb_build_object(
    'space_id', s.id, 'secret', s.secret, 'pairing_code', s.pairing_code,
    'member', public.ks_member_json(m));
end;
$$;

create or replace function public.ks_join_space(p_code text, p_name text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces;
  m public.ks_members;
  member_count int;
  replace_id uuid;
begin
  select * into s from public.ks_spaces
   where pairing_code = upper(trim(p_code))
     and (pairing_expires_at is null or pairing_expires_at > now());
  if not found then
    raise exception 'pairing code not found or expired';
  end if;

  select count(*) into member_count from public.ks_members where space_id = s.id;
  if member_count >= 2 then
    -- Regenerated code = partner re-pairing a new phone: replace the slot
    -- that did not create the code.
    select id into replace_id from public.ks_members
     where space_id = s.id and id is distinct from s.code_created_by
     order by created_at limit 1;
    if replace_id is null then
      raise exception 'space already has two members';
    end if;
    delete from public.ks_push_subscriptions where member_id = replace_id;
    delete from public.ks_members where id = replace_id;
  end if;

  insert into public.ks_members (space_id, name)
  values (s.id, coalesce(nullif(trim(p_name), ''), 'Kitty'))
  returning * into m;

  -- One-time code: burn it.
  update public.ks_spaces
     set pairing_code = null, pairing_expires_at = null
   where id = s.id;

  return jsonb_build_object(
    'space_id', s.id, 'secret', s.secret, 'pairing_code', null,
    'member', public.ks_member_json(m));
end;
$$;

create or replace function public.ks_regenerate_code(p_secret text, p_member_id uuid)
returns text language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  code text := public.ks_new_code();
begin
  update public.ks_spaces
     set pairing_code = code,
         pairing_expires_at = now() + interval '7 days',
         code_created_by = p_member_id
   where id = s.id;
  return code;
end;
$$;

create or replace function public.ks_leave(p_secret text, p_member_id uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  delete from public.ks_push_subscriptions
   where space_id = s.id and member_id = p_member_id;
  delete from public.ks_members where space_id = s.id and id = p_member_id;
end;
$$;

-- ---------------------------------------------------------------- state
create or replace function public.ks_get_state(p_secret text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  return public.ks_state_json(s.id, null);
end;
$$;

create or replace function public.ks_fetch_since(p_secret text, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  return public.ks_state_json(s.id, p_since);
end;
$$;

-- ---------------------------------------------------------------- actions
create or replace function public.ks_send_message(
  p_secret text, p_member_id uuid, p_kind text, p_love_kind text, p_body text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  m public.ks_messages;
begin
  if p_kind not in ('chat', 'love') then raise exception 'bad kind'; end if;
  insert into public.ks_messages (space_id, sender_id, kind, love_kind, body)
  values (s.id, p_member_id, p_kind,
          case when p_kind = 'love' then coalesce(p_love_kind, 'heart') end,
          case when p_kind = 'chat' then left(p_body, 1000) end)
  returning * into m;
  return public.ks_message_json(m);
end;
$$;

create or replace function public.ks_set_mood(p_secret text, p_member_id uuid, p_mood text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  m public.ks_members;
begin
  update public.ks_members
     set mood = p_mood, mood_updated_at = now()
   where space_id = s.id and id = p_member_id
  returning * into m;
  if not found then raise exception 'member not found'; end if;
  return public.ks_member_json(m);
end;
$$;

create or replace function public.ks_set_name(p_secret text, p_member_id uuid, p_name text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  m public.ks_members;
begin
  update public.ks_members
     set name = left(coalesce(nullif(trim(p_name), ''), name), 30)
   where space_id = s.id and id = p_member_id
  returning * into m;
  if not found then raise exception 'member not found'; end if;
  return public.ks_member_json(m);
end;
$$;

create or replace function public.ks_add_todo(p_secret text, p_member_id uuid, p_title text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  t public.ks_todos;
begin
  insert into public.ks_todos (space_id, title, created_by)
  values (s.id, left(trim(p_title), 200), p_member_id)
  returning * into t;
  return public.ks_todo_json(t);
end;
$$;

create or replace function public.ks_toggle_todo(p_secret text, p_member_id uuid, p_todo_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  t public.ks_todos;
begin
  update public.ks_todos
     set done = not done,
         done_by = case when not done then p_member_id else null end,
         updated_at = now()
   where space_id = s.id and id = p_todo_id
  returning * into t;
  if not found then raise exception 'todo not found'; end if;
  return public.ks_todo_json(t);
end;
$$;

create or replace function public.ks_delete_todo(p_secret text, p_member_id uuid, p_todo_id uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  delete from public.ks_todos where space_id = s.id and id = p_todo_id;
end;
$$;

create or replace function public.ks_add_stroke(p_secret text, p_member_id uuid, p_stroke jsonb)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  st public.ks_strokes;
  pts jsonb := coalesce(p_stroke -> 'points', '[]'::jsonb);
begin
  if jsonb_typeof(pts) <> 'array' or jsonb_array_length(pts) = 0
     or jsonb_array_length(pts) > 600 then
    raise exception 'bad stroke points';
  end if;
  insert into public.ks_strokes (space_id, author_id, group_id, color, width, erase, points)
  values (
    s.id, p_member_id,
    nullif(p_stroke ->> 'groupId', '')::uuid,
    coalesce(p_stroke ->> 'color', '#5f4491'),
    coalesce((p_stroke ->> 'width')::double precision, 0.012),
    coalesce((p_stroke ->> 'erase')::boolean, false),
    pts)
  returning * into st;
  return public.ks_stroke_json(st);
end;
$$;

create or replace function public.ks_delete_stroke(p_secret text, p_member_id uuid, p_stroke_id uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  -- Only your own strokes can be undone.
  delete from public.ks_strokes
   where space_id = s.id and id = p_stroke_id and author_id = p_member_id;
end;
$$;

create or replace function public.ks_clear_doodle(p_secret text, p_member_id uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  delete from public.ks_strokes where space_id = s.id;
end;
$$;

create or replace function public.ks_save_push(
  p_secret text, p_member_id uuid, p_endpoint text, p_keys jsonb, p_prefs jsonb)
returns void language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  insert into public.ks_push_subscriptions (space_id, member_id, endpoint, keys, prefs)
  values (s.id, p_member_id, p_endpoint, coalesce(p_keys, '{}'::jsonb),
          coalesce(p_prefs, '{"love":true,"chat":true,"mood":true,"todo":true,"doodle":true}'::jsonb))
  on conflict (endpoint) do update
     set space_id = excluded.space_id,
         member_id = excluded.member_id,
         keys = excluded.keys,
         prefs = excluded.prefs,
         updated_at = now();
  update public.ks_members set prefs = coalesce(p_prefs, prefs)
   where space_id = s.id and id = p_member_id;
end;
$$;

create or replace function public.ks_update_prefs(p_secret text, p_member_id uuid, p_prefs jsonb)
returns void language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  update public.ks_members set prefs = p_prefs
   where space_id = s.id and id = p_member_id;
  update public.ks_push_subscriptions set prefs = p_prefs, updated_at = now()
   where space_id = s.id and member_id = p_member_id;
end;
$$;

-- The publishable key may call the functions; the secret inside each call
-- is what actually guards the data.
grant execute on function
  public.ks_create_space(text),
  public.ks_join_space(text, text),
  public.ks_regenerate_code(text, uuid),
  public.ks_leave(text, uuid),
  public.ks_get_state(text),
  public.ks_fetch_since(text, timestamptz),
  public.ks_send_message(text, uuid, text, text, text),
  public.ks_set_mood(text, uuid, text),
  public.ks_set_name(text, uuid, text),
  public.ks_add_todo(text, uuid, text),
  public.ks_toggle_todo(text, uuid, uuid),
  public.ks_delete_todo(text, uuid, uuid),
  public.ks_add_stroke(text, uuid, jsonb),
  public.ks_delete_stroke(text, uuid, uuid),
  public.ks_clear_doodle(text, uuid),
  public.ks_save_push(text, uuid, text, jsonb, jsonb),
  public.ks_update_prefs(text, uuid, jsonb)
to anon, authenticated;
