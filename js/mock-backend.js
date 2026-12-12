// Kitty & Sam — in-memory mock backend.
//
// Implements exactly the same interface as the Supabase backend so the full
// UI (and the two-client tests) can run with no server. A MockServer holds
// the shared state; each MockBackend is one phone. Clients can be taken
// "offline" to prove catch-up-after-reconnect behaviour: while offline they
// receive no live events, and fetchSince() returns what they missed.
//
// In the browser, app.js can enable mock mode with ?mock=1 — state is then
// persisted to localStorage and synced between tabs with BroadcastChannel,
// so two tabs behave like two phones. That persistence lives in app.js;
// this module stays pure and node-testable.

import {
  generatePairingCode, normalisePairingCode, isValidPairingCode,
  mergeMessages, mergeStrokes, sortTodos, toggleTodo, uuid,
  normalisePrefs, recipientsForEvent, GALLERY_CAP,
} from './core.js';

export class MockServer {
  constructor() {
    this.spaces = new Map();       // spaceId -> space record
    this.byCode = new Map();       // pairing code -> spaceId
    this.listeners = new Map();    // spaceId -> Set<fn(event)>
    this.pushLog = [];             // every notify() that would have sent push
  }

  emit(spaceId, event, exceptClientId) {
    const set = this.listeners.get(spaceId);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.clientId !== exceptClientId) entry.fn(event);
    }
  }
}

let lastMs = 0;
function nowIso() {
  // Strictly increasing, like a database server clock with fine precision:
  // two events in the same millisecond still order deterministically.
  lastMs = Math.max(Date.now(), lastMs + 1);
  return new Date(lastMs).toISOString();
}

export class MockBackend {
  constructor(server = new MockServer()) {
    this.server = server;
    this.clientId = uuid();
    this.online = true;
    this.handlers = null;
    this.session = null;
    this._listenerEntry = null;
  }

  // Test/demo helpers -------------------------------------------------------
  setOnline(online) {
    this.online = online;
    if (this.handlers?.onConnection) {
      this.handlers.onConnection(online ? 'connected' : 'offline');
    }
  }

  _space(session) {
    const space = this.server.spaces.get(session.spaceId);
    if (!space || space.secret !== session.secret) {
      const err = new Error('This space could not be found. Check the pairing code and try again.');
      err.code = 'bad-secret';
      throw err;
    }
    return space;
  }

  _snapshot(space) {
    return {
      members: space.members.map(m => ({ ...m })),
      messages: mergeMessages([], space.messages),
      todos: sortTodos(space.todos),
      strokes: mergeStrokes([], space.strokes),
      pairingCode: space.pairingCode,
      countdown: space.countdown || null,
      answers: (space.answers || []).map(a => ({ ...a })),
      gallery: (space.gallery || []).map(g => ({ ...g, image: undefined })),
    };
  }

  // Pairing -----------------------------------------------------------------
  async createSpace(name) {
    const spaceId = uuid();
    const secret = uuid() + uuid().replaceAll('-', '');
    let code = generatePairingCode();
    while (this.server.byCode.has(code)) code = generatePairingCode();
    const member = { id: uuid(), name: name || 'Sam', mood: null, moodUpdatedAt: null, lastSeenAt: null, prefs: normalisePrefs(null) };
    const space = {
      id: spaceId, secret, pairingCode: code, codeCreatedBy: member.id,
      members: [member], messages: [], todos: [], strokes: [],
      countdown: null, answers: [], gallery: [],
      pushSubs: [], createdAt: nowIso(),
    };
    this.server.spaces.set(spaceId, space);
    this.server.byCode.set(code, spaceId);
    return { spaceId, secret, pairingCode: code, member: { ...member } };
  }

  async joinSpace(codeInput, name) {
    const code = normalisePairingCode(codeInput);
    if (!isValidPairingCode(code)) {
      const err = new Error('That code does not look right — it should be 6 letters/numbers.');
      err.code = 'bad-code';
      throw err;
    }
    const spaceId = this.server.byCode.get(code);
    const space = spaceId && this.server.spaces.get(spaceId);
    if (!space) {
      const err = new Error('No space found for that code. It may have expired — ask for a fresh one.');
      err.code = 'expired';
      throw err;
    }
    const member = { id: uuid(), name: name || 'Kitty', mood: null, moodUpdatedAt: null, lastSeenAt: null, prefs: normalisePrefs(null) };
    if (space.members.length >= 2) {
      // A regenerated code lets the partner re-pair a new phone: the slot
      // that did not create the code is replaced.
      const replaceIdx = space.members.findIndex(m => m.id !== space.codeCreatedBy);
      if (replaceIdx < 0) {
        const err = new Error('This space already has two people in it.');
        err.code = 'full';
        throw err;
      }
      const replaced = space.members[replaceIdx];
      space.members[replaceIdx] = member;
      space.pushSubs = space.pushSubs.filter(s => s.memberId !== replaced.id);
    } else {
      space.members.push(member);
    }
    // One-time code: burn it after a successful join.
    this.server.byCode.delete(code);
    space.pairingCode = null;
    this.server.emit(space.id, { type: 'member', members: space.members.map(m => ({ ...m })) }, this.clientId);
    return { spaceId: space.id, secret: space.secret, pairingCode: null, member: { ...member } };
  }

  async regenerateCode(session) {
    const space = this._space(session);
    if (space.pairingCode) this.server.byCode.delete(space.pairingCode);
    let code = generatePairingCode();
    while (this.server.byCode.has(code)) code = generatePairingCode();
    space.pairingCode = code;
    space.codeCreatedBy = session.memberId;
    this.server.byCode.set(code, space.id);
    return code;
  }

  // State / sync --------------------------------------------------------------
  async restore(session) {
    return this._snapshot(this._space(session));
  }

  async fetchSince(session, sinceIso) {
    const space = this._space(session);
    const snap = this._snapshot(space);
    if (!sinceIso) return snap;
    const w = Date.parse(sinceIso);
    const after = t => (typeof t === 'number' ? t : Date.parse(t)) > w;
    return {
      members: snap.members,
      messages: snap.messages.filter(m => after(m.createdAt)),
      todos: snap.todos.filter(t => after(t.updatedAt || t.createdAt)),
      strokes: snap.strokes.filter(s => after(s.createdAt)),
      pairingCode: snap.pairingCode,
      countdown: snap.countdown,
      answers: snap.answers,
      gallery: snap.gallery,
    };
  }

  subscribe(session, handlers) {
    this.session = session;
    this.handlers = handlers;
    const entry = {
      clientId: this.clientId,
      fn: (event) => {
        if (!this.online) return; // dropped connection: catch up on reconnect
        const h = this.handlers;
        if (!h) return;
        if (event.type === 'message') h.onMessage?.(event.message);
        else if (event.type === 'mood') h.onMood?.(event.member);
        else if (event.type === 'todo' || event.type === 'todo-delete') h.onTodo?.(event);
        else if (event.type === 'stroke') h.onStroke?.(event.stroke);
        else if (event.type === 'stroke-delete') h.onStrokeDelete?.(event.strokeId);
        else if (event.type === 'clear') h.onClear?.(event.by);
        else if (event.type === 'member') h.onMember?.(event.members);
        else if (event.type === 'seen') h.onSeen?.(event);
        else if (event.type === 'countdown') h.onCountdown?.(event.countdown);
        else if (event.type === 'answer') h.onAnswer?.(event.answer);
        else if (event.type === 'gallery') h.onGallery?.(event.item);
        else if (event.type === 'gallery-delete') h.onGalleryDelete?.(event.galleryId);
      },
    };
    this._listenerEntry = entry;
    if (!this.server.listeners.has(session.spaceId)) {
      this.server.listeners.set(session.spaceId, new Set());
    }
    this.server.listeners.get(session.spaceId).add(entry);
    handlers.onConnection?.(this.online ? 'connected' : 'offline');
    return () => {
      this.server.listeners.get(session.spaceId)?.delete(entry);
      this.handlers = null;
    };
  }

  // Actions -------------------------------------------------------------------
  async sendMessage(session, { kind, loveKind = null, body = null }) {
    const space = this._space(session);
    const message = {
      id: uuid(), senderId: session.memberId, kind, loveKind, body,
      createdAt: nowIso(),
    };
    space.messages.push(message);
    this.server.emit(space.id, { type: 'message', message }, this.clientId);
    return { ...message };
  }

  async markSeen(session) {
    const space = this._space(session);
    const member = space.members.find(m => m.id === session.memberId);
    if (!member) throw new Error('Member not found');
    member.lastSeenAt = nowIso();
    this.server.emit(space.id,
      { type: 'seen', memberId: session.memberId, lastSeenAt: member.lastSeenAt },
      this.clientId);
    return member.lastSeenAt;
  }

  async setMood(session, moodId) {
    const space = this._space(session);
    const member = space.members.find(m => m.id === session.memberId);
    if (!member) throw new Error('Member not found');
    member.mood = moodId;
    member.moodUpdatedAt = nowIso();
    this.server.emit(space.id, { type: 'mood', member: { ...member } }, this.clientId);
    return { ...member };
  }

  async setName(session, name) {
    const space = this._space(session);
    const member = space.members.find(m => m.id === session.memberId);
    if (!member) throw new Error('Member not found');
    member.name = name;
    this.server.emit(space.id, { type: 'member', members: space.members.map(m => ({ ...m })) }, this.clientId);
    return { ...member };
  }

  async addTodo(session, title) {
    const space = this._space(session);
    const todo = {
      id: uuid(), title, done: false, createdBy: session.memberId,
      doneBy: null, createdAt: nowIso(), updatedAt: nowIso(),
    };
    space.todos.push(todo);
    this.server.emit(space.id, { type: 'todo', todo: { ...todo } }, this.clientId);
    return { ...todo };
  }

  async toggleTodo(session, todoId) {
    const space = this._space(session);
    const idx = space.todos.findIndex(t => t.id === todoId);
    if (idx < 0) throw new Error('To-do not found');
    space.todos[idx] = toggleTodo(space.todos[idx], session.memberId, nowIso());
    const todo = { ...space.todos[idx] };
    this.server.emit(space.id, { type: 'todo', todo }, this.clientId);
    return todo;
  }

  async deleteTodo(session, todoId) {
    const space = this._space(session);
    space.todos = space.todos.filter(t => t.id !== todoId);
    this.server.emit(space.id, { type: 'todo-delete', todo: { id: todoId } }, this.clientId);
  }

  async addStroke(session, stroke) {
    const space = this._space(session);
    const saved = { ...stroke, authorId: session.memberId, createdAt: stroke.createdAt || nowIso() };
    space.strokes.push(saved);
    this.server.emit(space.id, { type: 'stroke', stroke: saved }, this.clientId);
    return saved;
  }

  async deleteStroke(session, strokeId) {
    const space = this._space(session);
    space.strokes = space.strokes.filter(s => s.id !== strokeId);
    this.server.emit(space.id, { type: 'stroke-delete', strokeId }, this.clientId);
  }

  async clearDoodle(session) {
    const space = this._space(session);
    space.strokes = [];
    this.server.emit(space.id, { type: 'clear', by: session.memberId }, this.clientId);
  }

  async savePushSubscription(session, subscription, prefs) {
    const space = this._space(session);
    const endpoint = subscription?.endpoint || `mock://${session.memberId}`;
    space.pushSubs = space.pushSubs.filter(s => s.endpoint !== endpoint);
    space.pushSubs.push({
      memberId: session.memberId, endpoint,
      keys: subscription?.keys || {}, prefs: normalisePrefs(prefs),
    });
    const member = space.members.find(m => m.id === session.memberId);
    if (member) member.prefs = normalisePrefs(prefs);
  }

  async updatePrefs(session, prefs) {
    const space = this._space(session);
    const member = space.members.find(m => m.id === session.memberId);
    if (member) member.prefs = normalisePrefs(prefs);
    for (const sub of space.pushSubs) {
      if (sub.memberId === session.memberId) sub.prefs = normalisePrefs(prefs);
    }
  }

  // In production this calls the Edge Function; here it records who would
  // have been pinged, using the same preference rules.
  async notify(session, event) {
    const space = this._space(session);
    const membersWithPrefs = space.members.map(m => {
      const sub = space.pushSubs.find(s => s.memberId === m.id);
      return { id: m.id, prefs: sub ? sub.prefs : m.prefs };
    });
    const recipients = recipientsForEvent(membersWithPrefs, {
      type: event.type, senderId: session.memberId,
    });
    this.server.pushLog.push({ spaceId: space.id, event, recipients, at: nowIso() });
    return { recipients };
  }

  async setCountdown(session, title, atIso) {
    const space = this._space(session);
    space.countdown = atIso
      ? { title: (title || 'Seeing each other').slice(0, 80), at: atIso }
      : null;
    this.server.emit(space.id,
      { type: 'countdown', countdown: space.countdown }, this.clientId);
    return space.countdown;
  }

  async answerQuestion(session, day, answer) {
    const space = this._space(session);
    space.answers = space.answers || [];
    let saved = space.answers.find(
      a => a.day === day && a.memberId === session.memberId);
    if (saved) {
      saved.answer = answer.slice(0, 1000);
      saved.updatedAt = nowIso();
    } else {
      saved = {
        id: uuid(), memberId: session.memberId, day,
        answer: answer.slice(0, 1000),
        createdAt: nowIso(), updatedAt: nowIso(),
      };
      space.answers.push(saved);
    }
    this.server.emit(space.id, { type: 'answer', answer: { ...saved } }, this.clientId);
    return { ...saved };
  }

  async saveGallery(session, imageDataUrl) {
    const space = this._space(session);
    space.gallery = space.gallery || [];
    const item = {
      id: uuid(), authorId: session.memberId,
      image: imageDataUrl, createdAt: nowIso(),
    };
    space.gallery.unshift(item);
    space.gallery = space.gallery.slice(0, GALLERY_CAP);
    const meta = { id: item.id, authorId: item.authorId, createdAt: item.createdAt };
    this.server.emit(space.id, { type: 'gallery', item: meta }, this.clientId);
    return meta;
  }

  async deleteGallery(session, galleryId) {
    const space = this._space(session);
    space.gallery = (space.gallery || []).filter(g => g.id !== galleryId);
    this.server.emit(space.id,
      { type: 'gallery-delete', galleryId }, this.clientId);
  }

  async galleryImages(session, ids) {
    const space = this._space(session);
    return (space.gallery || [])
      .filter(g => ids.includes(g.id))
      .map(g => ({ id: g.id, image: g.image }));
  }

  async leaveSpace(session) {
    const space = this.server.spaces.get(session.spaceId);
    if (!space) return;
    space.members = space.members.filter(m => m.id !== session.memberId);
    space.pushSubs = space.pushSubs.filter(s => s.memberId !== session.memberId);
    this.server.emit(space.id, { type: 'member', members: space.members.map(m => ({ ...m })) }, this.clientId);
  }
}
