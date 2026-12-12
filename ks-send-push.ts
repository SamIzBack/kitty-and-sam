// Kitty & Sam — push sender Edge Function.
//
// The app calls this after something happens (hug sent, chat, mood change,
// to-do, doodle). It re-checks the space secret server-side, finds the
// OTHER member's push subscriptions, applies their per-type toggles, and
// sends Web Push with the VAPID keys from function secrets.
//
// Secrets to set (Supabase dashboard → Edge Functions → Secrets):
//   VAPID_PUBLIC_KEY   — same value as in app/js/config.js
//   VAPID_PRIVATE_KEY  — from SETUP-SECRETS.md; never put it in the app
//   VAPID_SUBJECT      — e.g. mailto:samboizback@gmail.com
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.

import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3';

const NOTIFY_TYPES = ['love', 'chat', 'mood', 'todo', 'doodle'];

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'bad json' }, 400);
  }

  const secret = String(payload.secret || '');
  const memberId = String(payload.memberId || '');
  const type = String(payload.type || '');
  const title = String(payload.title || 'Kitty & Sam').slice(0, 80);
  const body = String(payload.body || '').slice(0, 180);
  const tag = String(payload.tag || type || 'ks').slice(0, 40);

  if (!secret || !memberId || !NOTIFY_TYPES.includes(type)) {
    return json({ error: 'missing fields' }, 400);
  }

  const vapidPublic = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPrivate = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubject = Deno.env.get('VAPID_SUBJECT') || 'mailto:samboizback@gmail.com';
  if (!vapidPublic || !vapidPrivate) {
    return json({ error: 'VAPID secrets not set' }, 500);
  }
  webpush.setVapidDetails(vapidSubject, vapidPublic, vapidPrivate);

  // New-style projects expose SUPABASE_SECRET_KEYS (a JSON map of named
  // secret keys); older ones expose SUPABASE_SERVICE_ROLE_KEY. Either
  // bypasses RLS for these lookups.
  let serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  try {
    const secretKeys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
    const first = Array.isArray(secretKeys)
      ? secretKeys[0]
      : (secretKeys.default || Object.values(secretKeys)[0]);
    if (typeof first === 'string' && first) serviceKey = first;
  } catch { /* fall back to the legacy key above */ }
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, serviceKey);

  // The secret is the credential: no matching space, no push.
  const { data: space, error: spaceError } = await supabase
    .from('ks_spaces')
    .select('id')
    .eq('secret', secret)
    .single();
  if (spaceError || !space) return json({ error: 'space not found' }, 403);

  // Sender must actually belong to the space.
  const { data: sender } = await supabase
    .from('ks_members')
    .select('id')
    .eq('space_id', space.id)
    .eq('id', memberId)
    .single();
  if (!sender) return json({ error: 'sender not in space' }, 403);

  const { data: subs, error: subsError } = await supabase
    .from('ks_push_subscriptions')
    .select('id, member_id, endpoint, keys, prefs')
    .eq('space_id', space.id)
    .neq('member_id', memberId);
  if (subsError) return json({ error: 'lookup failed' }, 500);

  const recipients: string[] = [];
  const deadEndpoints: string[] = [];

  for (const sub of subs || []) {
    const prefs = (sub.prefs || {}) as Record<string, boolean>;
    if (prefs[type] === false) continue; // their toggle says no
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: sub.keys },
        JSON.stringify({ title, body, tag, url: './' }),
        { TTL: 60 * 60 * 24 },
      );
      recipients.push(sub.member_id);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) deadEndpoints.push(sub.endpoint);
    }
  }

  if (deadEndpoints.length) {
    await supabase.from('ks_push_subscriptions')
      .delete().in('endpoint', deadEndpoints);
  }

  return json({ recipients, sent: recipients.length });
});
