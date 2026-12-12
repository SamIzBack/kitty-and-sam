-- Kitty & Sam v1.2 — extras: countdown, daily question, doodle gallery.
-- Run this once in the Supabase dashboard SQL editor.
-- Safe to re-run. (Mood 9-hour reset is app-side; no SQL needed for it.)

-- Countdown lives on the space: one shared date either person can set.
alter table public.ks_spaces
  add column if not exists countdown_title text,
  add column if not exists countdown_at timestamptz;

-- Daily question answers: one per person per day.
create table if not exists public.ks_answers (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.ks_spaces(id) on delete cascade,
  member_id uuid not null,
  day date not null,
  answer text not null check (char_length(answer) between 1 and 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (space_id, member_id, day)
);

-- Doodle gallery: small JPEG snapshots (data URLs), capped in the RPC.
create table if not exists public.ks_gallery (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.ks_spaces(id) on delete cascade,
  author_id uuid not null,
  image text not null check (char_length(image) <= 150000),
  created_at timestamptz not null default now()
);

create index if not exists ks_answers_space_idx
  on public.ks_answers(space_id, day);
create index if not exists ks_gallery_space_idx
  on public.ks_gallery(space_id, created_at);

alter table public.ks_answers enable row level security;
alter table public.ks_gallery enable row level security;

-- ---------------------------------------------------------------- helpers
create or replace function public.ks_answer_json(a public.ks_answers)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', a.id, 'memberId', a.member_id, 'day', a.day,
    'answer', a.answer, 'createdAt', a.created_at,
    'updatedAt', a.updated_at);
$$;

-- Gallery meta only: images are fetched on demand so state stays light.
create or replace function public.ks_gallery_meta_json(g public.ks_gallery)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', g.id, 'authorId', g.author_id, 'createdAt', g.created_at);
$$;

-- State now also carries countdown, recent answers and gallery meta.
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
    'pairing_code', (select pairing_code from public.ks_spaces where id = p_space_id),
    'countdown', (select case when countdown_at is null then null
                              else jsonb_build_object(
                                'title', countdown_title, 'at', countdown_at)
                         end
                    from public.ks_spaces where id = p_space_id),
    'answers', coalesce((select jsonb_agg(public.ks_answer_json(a) order by a.day)
                          from public.ks_answers a
                          where a.space_id = p_space_id
                            and a.day >= current_date - 30), '[]'::jsonb),
    'gallery', coalesce((select jsonb_agg(public.ks_gallery_meta_json(x)
                                           order by x.created_at desc)
                          from (select * from public.ks_gallery
                                 where space_id = p_space_id
                                 order by created_at desc limit 40) x), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

-- ---------------------------------------------------------------- actions
create or replace function public.ks_set_countdown(
  p_secret text, p_member_id uuid, p_title text, p_at timestamptz)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  if not exists (select 1 from public.ks_members
                  where space_id = s.id and id = p_member_id) then
    raise exception 'member not found';
  end if;
  update public.ks_spaces
     set countdown_title = case when p_at is null then null
                                else left(coalesce(nullif(trim(p_title), ''),
                                                   'Seeing each other'), 80) end,
         countdown_at = p_at
   where id = s.id;
  return (select case when countdown_at is null then null
                      else jsonb_build_object(
                        'title', countdown_title, 'at', countdown_at) end
            from public.ks_spaces where id = s.id);
end;
$$;

create or replace function public.ks_answer_question(
  p_secret text, p_member_id uuid, p_day date, p_answer text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  a public.ks_answers;
begin
  if not exists (select 1 from public.ks_members
                  where space_id = s.id and id = p_member_id) then
    raise exception 'member not found';
  end if;
  insert into public.ks_answers (space_id, member_id, day, answer)
  values (s.id, p_member_id, p_day, left(trim(p_answer), 1000))
  on conflict (space_id, member_id, day) do update
     set answer = excluded.answer, updated_at = now()
  returning * into a;
  return public.ks_answer_json(a);
end;
$$;

create or replace function public.ks_save_doodle(
  p_secret text, p_member_id uuid, p_image text)
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  s public.ks_spaces := public.ks_space_by_secret(p_secret);
  g public.ks_gallery;
begin
  if not exists (select 1 from public.ks_members
                  where space_id = s.id and id = p_member_id) then
    raise exception 'member not found';
  end if;
  if p_image is null or char_length(p_image) > 150000
     or p_image not like 'data:image/jpeg;base64,%' then
    raise exception 'bad image';
  end if;
  insert into public.ks_gallery (space_id, author_id, image)
  values (s.id, p_member_id, p_image)
  returning * into g;
  -- Keep the newest 40; older snapshots fall off the end.
  delete from public.ks_gallery
   where space_id = s.id and id not in (
     select id from public.ks_gallery
      where space_id = s.id
      order by created_at desc limit 40);
  return public.ks_gallery_meta_json(g);
end;
$$;

create or replace function public.ks_delete_gallery(
  p_secret text, p_member_id uuid, p_gallery_id uuid)
returns void language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  if not exists (select 1 from public.ks_members
                  where space_id = s.id and id = p_member_id) then
    raise exception 'member not found';
  end if;
  delete from public.ks_gallery
   where space_id = s.id and id = p_gallery_id;
end;
$$;

create or replace function public.ks_gallery_images(
  p_secret text, p_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', g.id, 'image', g.image))
    from public.ks_gallery g
    where g.space_id = s.id and g.id = any(p_ids)
  ), '[]'::jsonb);
end;
$$;

grant execute on function
  public.ks_set_countdown(text, uuid, text, timestamptz),
  public.ks_answer_question(text, uuid, date, text),
  public.ks_save_doodle(text, uuid, text),
  public.ks_delete_gallery(text, uuid, uuid),
  public.ks_gallery_images(text, uuid[])
to anon, authenticated;
