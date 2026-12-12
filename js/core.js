// Kitty & Sam — pure core logic shared by the app and the node tests.
// No DOM, no network: everything here is deterministic and unit-testable.

export const APP_VERSION = '1.1.0';

export const MOODS = [
  { id: 'happy',       emoji: '😊', label: 'Happy' },
  { id: 'loved',       emoji: '🥰', label: 'Loved up' },
  { id: 'calm',        emoji: '😌', label: 'Calm' },
  { id: 'sleepy',      emoji: '😴', label: 'Sleepy' },
  { id: 'tired',       emoji: '🥱', label: 'Tired' },
  { id: 'missing',     emoji: '💭', label: 'Missing you' },
  { id: 'need-hug',    emoji: '🤗', label: 'Need a hug' },
  { id: 'busy',        emoji: '💼', label: 'Busy' },
  { id: 'not-great',   emoji: '🤒', label: 'Not great' },
  { id: 'sad',         emoji: '😢', label: 'Sad' },
];

export function moodById(id) {
  return MOODS.find(m => m.id === id) || null;
}

export const LOVE_KINDS = {
  hug:   { emoji: '🤗', label: 'Hug',   verb: 'sent you a hug' },
  kiss:  { emoji: '💋', label: 'Kiss',  verb: 'sent you a kiss' },
  heart: { emoji: '💜', label: 'Heart', verb: 'sent you a heart' },
};

// Notification event types a person can toggle in their own settings.
export const NOTIFY_TYPES = ['love', 'chat', 'mood', 'todo', 'doodle', 'seen'];

export const DEFAULT_PREFS = { love: true, chat: true, mood: true, todo: true, doodle: true, seen: true };

export function normalisePrefs(prefs) {
  const out = { ...DEFAULT_PREFS };
  if (prefs && typeof prefs === 'object') {
    for (const t of NOTIFY_TYPES) {
      if (typeof prefs[t] === 'boolean') out[t] = prefs[t];
    }
  }
  return out;
}

// Decide who should be pinged for an event.
// members: [{id, prefs}] (prefs may be missing -> defaults)
// event:   {type, senderId}
// Returns array of member ids to notify. The sender is never notified.
export function recipientsForEvent(members, event) {
  if (!event || !NOTIFY_TYPES.includes(event.type)) return [];
  return (members || [])
    .filter(m => m && m.id && m.id !== event.senderId)
    .filter(m => normalisePrefs(m.prefs)[event.type])
    .map(m => m.id);
}

// ---- Pairing codes -------------------------------------------------------
// 6 characters from an unambiguous alphabet (no 0/O, 1/I/L), grouped XXX-XXX
// for reading aloud. The code is only a short-lived key to fetch the space's
// long random secret; it is not the long-term credential.
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 6;

export function generatePairingCode(rand = Math.random) {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[Math.floor(rand() * CODE_ALPHABET.length) % CODE_ALPHABET.length];
  }
  return code;
}

export function formatPairingCode(code) {
  const c = normalisePairingCode(code);
  return c.length === CODE_LENGTH ? `${c.slice(0, 3)}-${c.slice(3)}` : c;
}

// Accept what a human types: any case, spaces, hyphens.
export function normalisePairingCode(input) {
  return String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isValidPairingCode(input) {
  const c = normalisePairingCode(input);
  if (c.length !== CODE_LENGTH) return false;
  return [...c].every(ch => CODE_ALPHABET.includes(ch));
}

// ---- Messages ------------------------------------------------------------
// A message: {id, senderId, kind: 'chat'|'love', loveKind?, body?, createdAt}
// createdAt is an ISO string or epoch ms; ordering is by (createdAt, id) so
// two phones converge on the same order even with clock skew on ties.
export function messageTime(m) {
  const t = typeof m.createdAt === 'number' ? m.createdAt : Date.parse(m.createdAt);
  return Number.isFinite(t) ? t : 0;
}

export function compareMessages(a, b) {
  const dt = messageTime(a) - messageTime(b);
  if (dt !== 0) return dt;
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
}

// Merge incoming messages into an existing list: dedupe by id (the incoming
// copy wins, so an optimistic local copy is replaced by the confirmed row),
// keep sorted order. Returns a new array; inputs are not mutated.
export function mergeMessages(existing, incoming) {
  const byId = new Map();
  for (const m of existing || []) if (m && m.id) byId.set(m.id, m);
  for (const m of incoming || []) if (m && m.id) byId.set(m.id, m);
  return [...byId.values()].sort(compareMessages);
}

// Messages after a watermark (for catch-up fetch / unread counts).
export function messagesAfter(messages, watermarkIso) {
  if (!watermarkIso) return [...(messages || [])];
  const w = Date.parse(watermarkIso);
  return (messages || []).filter(m => messageTime(m) > w);
}

export function unreadCount(messages, myId, lastReadIso) {
  return messagesAfter(messages, lastReadIso)
    .filter(m => m.senderId !== myId && m.kind === 'chat').length;
}

// ---- To-dos --------------------------------------------------------------
// A to-do: {id, title, done, createdBy, doneBy, createdAt, updatedAt}
export function applyTodoEvent(todos, event) {
  const list = (todos || []).map(t => ({ ...t }));
  if (!event || !event.todo) return list;
  const idx = list.findIndex(t => t.id === event.todo.id);
  if (event.type === 'todo-delete') {
    return idx >= 0 ? list.filter(t => t.id !== event.todo.id) : list;
  }
  if (idx >= 0) list[idx] = { ...list[idx], ...event.todo };
  else list.push({ ...event.todo });
  return sortTodos(list);
}

export function sortTodos(todos) {
  return [...(todos || [])].sort((a, b) => {
    if (!!a.done !== !!b.done) return a.done ? 1 : -1; // open first
    const dt = messageTime(a) - messageTime(b);
    if (dt !== 0) return dt;
    return String(a.id) < String(b.id) ? -1 : 1;
  });
}

export function toggleTodo(todo, memberId, nowIso) {
  const done = !todo.done;
  return {
    ...todo,
    done,
    doneBy: done ? memberId : null,
    updatedAt: nowIso,
  };
}

// ---- Doodle --------------------------------------------------------------
// Stroke points are normalised to 0..1 in both axes against a square-ish
// reference box, so a stroke drawn on one phone lands in the same relative
// place on the other, whatever the screen size.
export function normalisePoint(x, y, width, height) {
  if (!width || !height) return { x: 0, y: 0 };
  return {
    x: clamp01(x / width),
    y: clamp01(y / height),
  };
}

export function denormalisePoint(p, width, height) {
  return { x: clamp01(p.x) * width, y: clamp01(p.y) * height };
}

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

// Round points for storage/broadcast (4dp is plenty) and drop points that
// are too close together, which keeps payloads small on mobile data.
export function compactPoints(points, minDist = 0.002) {
  const out = [];
  for (const p of points || []) {
    const q = { x: round4(clamp01(p.x)), y: round4(clamp01(p.y)) };
    const last = out[out.length - 1];
    if (!last || Math.hypot(q.x - last.x, q.y - last.y) >= minDist) out.push(q);
  }
  return out;
}

function round4(v) { return Math.round(v * 10000) / 10000; }

export function serialiseStroke(stroke) {
  return {
    id: stroke.id,
    authorId: stroke.authorId,
    color: stroke.color,
    width: stroke.width,          // normalised to canvas width
    erase: !!stroke.erase,
    points: compactPoints(stroke.points),
    createdAt: stroke.createdAt,
  };
}

export function isValidStroke(s) {
  return !!s && typeof s.id === 'string' && Array.isArray(s.points) &&
    s.points.length > 0 &&
    s.points.every(p => Number.isFinite(p.x) && Number.isFinite(p.y));
}

// Merge strokes by id, ordered by creation (draw order matters for eraser).
export function mergeStrokes(existing, incoming) {
  const byId = new Map();
  for (const s of existing || []) if (isValidStroke(s)) byId.set(s.id, s);
  for (const s of incoming || []) if (isValidStroke(s)) byId.set(s.id, s);
  return [...byId.values()].sort(compareMessages);
}

// ---- Misc ----------------------------------------------------------------
export function uuid(rand = Math.random) {
  // RFC4122 v4; uses crypto when available.
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const b = new Uint8Array(16);
  for (let i = 0; i < 16; i++) b[i] = Math.floor(rand() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(v => v.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function timeAgo(iso, now = Date.now()) {
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 45) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return h === 1 ? '1 hour ago' : `${h} hours ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

export function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// Read receipts: the last message I sent, and whether my partner's
// lastSeenAt has reached it. Returns { messageId, seen } or null.
export function seenState(messages, myId, partnerLastSeenAt) {
  const mine = (messages || []).filter(m => m.senderId === myId && !m.pending);
  if (!mine.length) return null;
  const last = mine[mine.length - 1];
  const seen = !!partnerLastSeenAt &&
    new Date(partnerLastSeenAt).getTime() >= new Date(last.createdAt).getTime();
  return { messageId: last.id, seen };
}
