-- Kitty & Sam — push lookup helpers (run once in SQL Editor).
-- Lets the ks-send-push Edge Function find the partner's push
-- subscriptions using only the space secret, no service key needed.

create or replace function public.ks_push_targets(p_secret text, p_member_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  if not exists (select 1 from public.ks_members
                  where space_id = s.id and id = p_member_id) then
    raise exception 'sender not in space';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'memberId', sub.member_id,
      'endpoint', sub.endpoint,
      'keys', sub.keys,
      'prefs', sub.prefs))
    from public.ks_push_subscriptions sub
    where sub.space_id = s.id and sub.member_id <> p_member_id
  ), '[]'::jsonb);
end;
$$;

create or replace function public.ks_prune_push(p_secret text, p_endpoints text[])
returns void language plpgsql volatile security definer set search_path = public as $$
declare s public.ks_spaces := public.ks_space_by_secret(p_secret);
begin
  delete from public.ks_push_subscriptions
   where space_id = s.id and endpoint = any(p_endpoints);
end;
$$;

grant execute on function
  public.ks_push_targets(text, uuid),
  public.ks_prune_push(text, text[])
to anon, authenticated;
