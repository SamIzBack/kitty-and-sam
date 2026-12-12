// Kitty & Sam — Supabase backend.
//
// Access model (see supabase/schema.sql): tables have RLS enabled with no
// direct anon policies, so the publishable key alone cannot read anything.
// Every read/write goes through a SECURITY DEFINER RPC that checks the
// space's long random secret. Live updates ride a Realtime broadcast
// channel whose topic contains that secret, so only the two paired phones
// can find it. Catch-up after a drop is an RPC fetch-since.

import { CONFIG } from './config.js';
import { normalisePairingCode, isValidPairingCode, uuid } from './core.js';

const CDN = 'https://esm.sh/@supabase/supabase-js@2';

export class SupabaseBackend {
  constructor() {
    this.client = null;
    this.channel = null;
    this.handlers = null;
    this.session = null;
    this.clientId = uuid();
  }

  async _db() {
    if (!this.client) {
      const { createClient } = await import(/* @vite-ignore */ CDN);
      this.client = createClient(CONFIG.supabaseUrl, CONFIG.supabasePublishableKey, {
        auth: { persistSession: false },
      });
    }
    return this.client;
  }

  async _rpc(fn, args) {
    const db = await this._db();
    const { data, error } = await db.rpc(fn, args);
    if (error) {
      const err = new Error(friendlyError(error));
      err.code = error.code || 'rpc';
      err.detail = error.message;
      throw err;
    }
    return data;
  }

  // Pairing -----------------------------------------------------------------
  async createSpace(name) {
    const data = await this._rpc('ks_create_space', { p_name: name });
    return {
      spaceId: data.space_id, secret: data.secret,
      pairingCode: data.pairing_code, member: data.member,
    };
  }

  async joinSpace(codeInput, name) {
    const code = normalisePairingCode(codeInput);
    if (!isValidPairingCode(code)) {
      const err = new Error('That code does not look right — it should be 6 letters/numbers.');
      err.code = 'bad-code';
      throw err;
    }
    const data = await this._rpc('ks_join_space', { p_code: code, p_name: name });
    return {
      spaceId: data.space_id, secret: data.secret,
      pairingCode: null, member: data.member,
    };
  }

  async regenerateCode(session) {
    return this._rpc('ks_regenerate_code', {
      p_secret: session.secret, p_member_id: session.memberId,
    });
  }

  // State / sync --------------------------------------------------------------
  async restore(session) {
    const data = await this._rpc('ks_get_state', { p_secret: session.secret });
    return normaliseState(data);
  }

  async fetchSince(session, sinceIso) {
    const data = await this._rpc('ks_fetch_since', {
      p_secret: session.secret, p_since: sinceIso || null,
    });
    return normaliseState(data);
  }

  subscribe(session, handlers) {
    this.session = session;
    this.handlers = handlers;
    let closed = false;

    const onOnline = () => handlers.onConnection?.('connected');
    const onOffline = () => handlers.onConnection?.('offline');
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    (async () => {
      const db = await this._db();
      if (closed) return;
      const channel = db.channel(`ks-${session.secret}`, {
        config: { broadcast: { self: false }, presence: { key: session.memberId } },
      });
      this.channel = channel;
      const route = (type) => ({ payload }) => {
        if (!payload || payload.from === this.clientId) return;
        const h = this.handlers;
        if (!h) return;
        if (type === 'message') h.onMessage?.(payload.message);
        else if (type === 'mood') h.onMood?.(payload.member);
        else if (type === 'todo' || type === 'todo-delete') h.onTodo?.(payload);
        else if (type === 'stroke') h.onStroke?.(payload.stroke);
        else if (type === 'stroke-delete') h.onStrokeDelete?.(payload.strokeId);
        else if (type === 'clear') h.onClear?.(payload.by);
        else if (type === 'member') h.onMember?.(payload.members);
        else if (type === 'seen') h.onSeen?.(payload);
        else if (type === 'countdown') h.onCountdown?.(payload.countdown);
        else if (type === 'answer') h.onAnswer?.(payload.answer);
        else if (type === 'gallery') h.onGallery?.(payload.item);
        else if (type === 'gallery-delete') h.onGalleryDelete?.(payload.galleryId);
      };
      for (const type of ['message', 'mood', 'todo', 'todo-delete', 'stroke', 'stroke-delete', 'clear', 'member', 'seen', 'countdown', 'answer', 'gallery', 'gallery-delete']) {
        channel.on('broadcast', { event: type }, route(type));
      }
      channel.on('presence', { event: 'sync' }, () => {
        const state = channel.presenceState();
        handlers.onPresence?.(Object.keys(state));
      });
      channel.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          handlers.onConnection?.('connected');
          try { await channel.track({ memberId: session.memberId, at: Date.now() }); } catch { /* presence is a bonus */ }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          if (!closed) handlers.onConnection?.('offline');
        }
      });
    })().catch(() => handlers.onConnection?.('offline'));

    return () => {
      closed = true;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (this.channel && this.client) this.client.removeChannel(this.channel);
      this.channel = null;
      this.handlers = null;
    };
  }

  async _broadcast(type, payload) {
    if (!this.channel) return;
    try {
      await this.channel.send({
        type: 'broadcast', event: type,
        payload: { ...payload, from: this.clientId },
      });
    } catch { /* partner catches up via fetch-since; never block the sender */ }
  }

  // Actions -------------------------------------------------------------------
  async sendMessage(session, { kind, loveKind = null, body = null }) {
    const message = await this._rpc('ks_send_message', {
      p_secret: session.secret, p_member_id: session.memberId,
      p_kind: kind, p_love_kind: loveKind, p_body: body,
    });
    this._broadcast('message', { message });
    return message;
  }

  async markSeen(session) {
    const at = await this._rpc('ks_mark_seen', {
      p_secret: session.secret, p_member_id: session.memberId,
    });
    this._broadcast('seen', { memberId: session.memberId, lastSeenAt: at });
    return at;
  }

  async setMood(session, moodId) {
    const member = await this._rpc('ks_set_mood', {
      p_secret: session.secret, p_member_id: session.memberId, p_mood: moodId,
    });
    this._broadcast('mood', { member });
    return member;
  }

  async setName(session, name) {
    const member = await this._rpc('ks_set_name', {
      p_secret: session.secret, p_member_id: session.memberId, p_name: name,
    });
    const state = await this.restore(session).catch(() => null);
    if (state) this._broadcast('member', { members: state.members });
    return member;
  }

  async addTodo(session, title) {
    const todo = await this._rpc('ks_add_todo', {
      p_secret: session.secret, p_member_id: session.memberId, p_title: title,
    });
    this._broadcast('todo', { type: 'todo', todo });
    return todo;
  }

  async toggleTodo(session, todoId) {
    const todo = await this._rpc('ks_toggle_todo', {
      p_secret: session.secret, p_member_id: session.memberId, p_todo_id: todoId,
    });
    this._broadcast('todo', { type: 'todo', todo });
    return todo;
  }

  async deleteTodo(session, todoId) {
    await this._rpc('ks_delete_todo', {
      p_secret: session.secret, p_member_id: session.memberId, p_todo_id: todoId,
    });
    this._broadcast('todo-delete', { type: 'todo-delete', todo: { id: todoId } });
  }

  async addStroke(session, stroke) {
    const saved = await this._rpc('ks_add_stroke', {
      p_secret: session.secret, p_member_id: session.memberId,
      p_stroke: stroke,
    });
    this._broadcast('stroke', { stroke: saved });
    return saved;
  }

  async deleteStroke(session, strokeId) {
    await this._rpc('ks_delete_stroke', {
      p_secret: session.secret, p_member_id: session.memberId, p_stroke_id: strokeId,
    });
    this._broadcast('stroke-delete', { strokeId });
  }

  async clearDoodle(session) {
    await this._rpc('ks_clear_doodle', {
      p_secret: session.secret, p_member_id: session.memberId,
    });
    this._broadcast('clear', { by: session.memberId });
  }

  async savePushSubscription(session, subscription, prefs) {
    await this._rpc('ks_save_push', {
      p_secret: session.secret, p_member_id: session.memberId,
      p_endpoint: subscription.endpoint,
      p_keys: subscription.keys || {},
      p_prefs: prefs,
    });
  }

  async updatePrefs(session, prefs) {
    await this._rpc('ks_update_prefs', {
      p_secret: session.secret, p_member_id: session.memberId, p_prefs: prefs,
    });
  }

  // Ask the Edge Function to push to the partner. The function re-checks
  // the space secret and each recipient's toggles before sending.
  async notify(session, event) {
    try {
      const res = await fetch(
        `${CONFIG.supabaseUrl}/functions/v1/${CONFIG.pushFunctionName}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: CONFIG.supabasePublishableKey,
            Authorization: `Bearer ${CONFIG.supabasePublishableKey}`,
          },
          body: JSON.stringify({
            secret: session.secret,
            memberId: session.memberId,
            type: event.type,
            title: event.title,
            body: event.body,
            tag: event.tag || event.type,
          }),
        },
      );
      if (!res.ok) return { recipients: [], error: `push ${res.status}` };
      return await res.json().catch(() => ({ recipients: [] }));
    } catch (e) {
      return { recipients: [], error: String(e) };
    }
  }

  async setCountdown(session, title, atIso) {
    const countdown = await this._rpc('ks_set_countdown', {
      p_secret: session.secret, p_member_id: session.memberId,
      p_title: title || null, p_at: atIso || null,
    });
    this._broadcast('countdown', { countdown });
    return countdown;
  }

  async answerQuestion(session, day, answer) {
    const saved = await this._rpc('ks_answer_question', {
      p_secret: session.secret, p_member_id: session.memberId,
      p_day: day, p_answer: answer,
    });
    this._broadcast('answer', { answer: saved });
    return saved;
  }

  async saveGallery(session, imageDataUrl) {
    const item = await this._rpc('ks_save_doodle', {
      p_secret: session.secret, p_member_id: session.memberId,
      p_image: imageDataUrl,
    });
    this._broadcast('gallery', { item });
    return item;
  }

  async deleteGallery(session, galleryId) {
    await this._rpc('ks_delete_gallery', {
      p_secret: session.secret, p_member_id: session.memberId,
      p_gallery_id: galleryId,
    });
    this._broadcast('gallery-delete', { galleryId });
  }

  async galleryImages(session, ids) {
    if (!ids?.length) return [];
    return this._rpc('ks_gallery_images', {
      p_secret: session.secret, p_ids: ids,
    });
  }

  async leaveSpace(session) {
    await this._rpc('ks_leave', {
      p_secret: session.secret, p_member_id: session.memberId,
    });
    const state = await this.restore(session).catch(() => null);
    if (state) this._broadcast('member', { members: state.members });
  }
}

function normaliseState(data) {
  return {
    members: data?.members || [],
    messages: data?.messages || [],
    todos: data?.todos || [],
    strokes: data?.strokes || [],
    pairingCode: data?.pairing_code ?? null,
    // undefined when the v1.2 migration has not been run yet: keep local.
    countdown: data && 'countdown' in data ? data.countdown : undefined,
    answers: data?.answers || [],
    gallery: data?.gallery || [],
  };
}

function friendlyError(error) {
  const msg = String(error?.message || '');
  if (/pairing code/i.test(msg)) return 'No space found for that code. It may have expired — ask for a fresh one.';
  if (/already has two/i.test(msg)) return 'This space already has two people in it.';
  if (/space not found|bad secret/i.test(msg)) return 'This space could not be found. You may need to pair again.';
  if (/Failed to fetch|NetworkError/i.test(msg)) return 'No connection — check your signal and try again.';
  return 'Something went wrong. Please try again in a moment.';
}
