// Kitty & Sam — pure core logic shared by the app and the node tests.
// No DOM, no network: everything here is deterministic and unit-testable.

export const APP_VERSION = '1.2.0';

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
export const NOTIFY_TYPES = ['love', 'chat', 'mood', 'todo', 'doodle', 'seen', 'question'];

export const DEFAULT_PREFS = { love: true, chat: true, mood: true, todo: true, doodle: true, seen: true, question: true };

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

// ---- v1.2 extras ----------------------------------------------------------

// Mood auto-reset: a feeling older than 9 hours counts as cleared on both
// phones. Pure timestamp check, so both sides agree without any server job;
// the stored mood/timestamp are left untouched (setting a new mood just
// overwrites them).
export const MOOD_TTL_MS = 9 * 60 * 60 * 1000;

export function effectiveMood(member, now = Date.now()) {
  if (!member || !member.mood || !moodById(member.mood)) return null;
  const t = Date.parse(member.moodUpdatedAt || '');
  if (!Number.isFinite(t)) return null;
  return now - t < MOOD_TTL_MS ? member.mood : null;
}

// Countdown to a shared date (e.g. next seeing each other).
// atIso may be a date ('2026-12-25') or full ISO datetime.
export function countdownParts(atIso, now = Date.now()) {
  if (!atIso) return null;
  const target = Date.parse(atIso.length === 10 ? atIso + 'T00:00:00' : atIso);
  if (!Number.isFinite(target)) return null;
  const diff = target - now;
  const past = diff <= 0;
  const abs = Math.abs(diff);
  return {
    past,
    days: Math.floor(abs / 86400000),
    hours: Math.floor((abs % 86400000) / 3600000),
    minutes: Math.floor((abs % 3600000) / 60000),
    totalMs: diff,
  };
}

export function countdownLabel(atIso, now = Date.now()) {
  const p = countdownParts(atIso, now);
  if (!p) return '';
  if (p.past) {
    if (p.days === 0 && p.hours < 24) return 'It\'s today! 💜';
    return p.days === 1 ? 'That was yesterday' : `That was ${p.days} days ago`;
  }
  const bits = [];
  if (p.days > 0) bits.push(p.days === 1 ? '1 day' : `${p.days} days`);
  if (p.hours > 0) bits.push(p.hours === 1 ? '1 hour' : `${p.hours} hours`);
  if (p.days === 0 && p.hours === 0) {
    bits.push(p.minutes <= 1 ? 'less than a minute' : `${p.minutes} minutes`);
  }
  return bits.join(', ') + ' to go';
}

// Daily question: one warm question per day, same on both phones, rotating
// through the bank by calendar day so it does not repeat for ~3 months.
export const QUESTIONS = [
  'What is a small thing I do that always makes you smile?',
  'If we had a whole free day together tomorrow, how would you spend it?',
  'What is your favourite memory of us so far?',
  'What song reminds you of me, and why?',
  'What is one thing you are looking forward to doing with me?',
  'When did you last think of me out of the blue? What set it off?',
  'What is the best compliment you have ever had?',
  'If we could teleport anywhere for tea tonight, where would we go?',
  'What is something new you would like us to try together?',
  'What does a perfect lazy Sunday look like to you?',
  'Which of my habits do you secretly find cute?',
  'What is a film you could watch with me again and again?',
  'What is the kindest thing anyone has ever done for you?',
  'If we won a modest bit of money, what would you treat us to first?',
  'What is your go-to comfort food, and who makes it best?',
  'What is one place from your childhood you would love to show me?',
  'What makes you feel most loved: words, time, hugs, help, or gifts?',
  'What is a tiny luxury that makes your day better?',
  'Which season suits us best, and what would we be doing in it?',
  'What is the funniest thing that has happened to you lately?',
  'If you could relive one day with me, which day would it be?',
  'What is something you are proud of this year?',
  'What would our dream little home have in it?',
  'What is a question you have always wanted to ask me?',
  'How do you like to be cheered up when you are having a rough day?',
  'What is your favourite photo of us, or of me?',
  'If we had a pet together, what would it be and what would we call it?',
  'What is the best meal we have ever shared?',
  'What is one thing on your bucket list we could do together?',
  'When do you feel closest to me?',
  'What is a smell that instantly takes you somewhere happy?',
  'What would you cook for me if you wanted to impress me?',
  'Which of my messages have you read more than once?',
  'What is something you wish people knew about you?',
  'If we could have dinner with any two people, who would you pick?',
  'What is your favourite way to spend an evening in?',
  'What is a song you would put on a playlist for us?',
  'What is the nicest thing I have said to you?',
  'Where would you take me on a surprise day out?',
  'What is one small goal you have for this month?',
  'What did you think of me when we first met?',
  'What is your idea of a perfect hug?',
  'Which holiday would you love us to take one day?',
  'What is something that always makes you laugh, however bad the day?',
  'What is your favourite thing about your home town?',
  'If we swapped phones for a day, what would surprise me most?',
  'What is a book, show or game you wish I would try?',
  'When were you last really, properly happy? What was happening?',
  'What is one thing you would like more of in our chats?',
  'What does love look like on an ordinary Tuesday to you?',
  'What is your favourite time of day to talk to me?',
  'Which of my quirks would you never change?',
  'What is a treat you think you deserve this week?',
  'If we could learn something together, what would it be?',
  'What is the best advice you have ever been given?',
  'What is a memory from school that still makes you grin?',
  'How would you describe us to someone who has never met us?',
  'What is one thing you are grateful for today?',
  'What would a perfect birthday look like for you?',
  'Which takeaway order says the most about you?',
  'What is something you have changed your mind about over the years?',
  'If you could send a message to yourself five years ago, what would it say?',
  'What is your favourite sound in the world?',
  'What is a small adventure we could have near home?',
  'When I am not there, what do you miss most?',
  'What is one thing you would like us to celebrate more often?',
  'Which fictional couple do we remind you of, if any?',
  'What is your dream job if money did not matter?',
  'What is the best cup of tea or coffee you have ever had, and where?',
  'What is something you do that you hope I notice?',
  'If we had matching jumpers, what would be on them?',
  'What is a place you feel completely at peace?',
  'What is your favourite thing I wear?',
  'How do you like your mornings to start?',
  'What is one worry you would like to share with me today?',
  'What is a childhood food you still love?',
  'Which of our inside jokes is your favourite?',
  'What would you do with an extra hour every day?',
  'What is something beautiful you saw recently?',
  'If we wrote a book about us, what would the title be?',
  'What is your favourite way I say goodnight?',
  'What is a skill you have that not many people know about?',
  'Where is the furthest you have ever travelled, and what was it like?',
  'What is one thing that would make this week better?',
  'What do you think we are really good at as a couple?',
  'If you could freeze one moment with me forever, which one?',
  'What is your favourite thing to hear from me?',
  'What is a tradition you would like us to start?',
  'How has your taste in music changed over the years?',
  'What is the loveliest view you have ever seen?',
  'What is something you are looking forward to this year?',
  'If we could only keep three photos, which would you choose?',
  'What is one way I can support you better?',
  'What made you smile today, however small?',
];

// Local calendar day key, e.g. '2026-12-12'. Both phones in the same
// timezone agree; answers are stored against this key.
export function dayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function questionForDay(key) {
  const ms = Date.parse(key + 'T00:00:00Z');
  if (!Number.isFinite(ms)) return QUESTIONS[0];
  const dayNumber = Math.floor(ms / 86400000);
  const idx = ((dayNumber % QUESTIONS.length) + QUESTIONS.length) % QUESTIONS.length;
  return QUESTIONS[idx];
}

// Answers: {id, memberId, day, answer, createdAt, updatedAt}.
// Reveal rule: you see your partner's answer only once you have answered.
export function answersForDay(answers, day, myId) {
  const todays = (answers || []).filter(a => a && a.day === day);
  const mine = todays.find(a => a.memberId === myId) || null;
  const partner = todays.find(a => a.memberId !== myId) || null;
  return { mine, partner, partnerVisible: !!(mine && partner) };
}

export function mergeAnswers(existing, incoming) {
  const byKey = new Map();
  for (const a of [...(existing || []), ...(incoming || [])]) {
    if (a && a.day && a.memberId) byKey.set(`${a.day}|${a.memberId}`, a);
  }
  return [...byKey.values()].sort((a, b) =>
    a.day < b.day ? -1 : a.day > b.day ? 1 : 0);
}

// Doodle gallery: saved snapshots, newest first, capped so storage and the
// initial load stay small. Meta only here; images load on demand.
export const GALLERY_CAP = 40;

export function mergeGallery(existing, incoming) {
  const byId = new Map();
  for (const g of [...(existing || []), ...(incoming || [])]) {
    if (g && g.id) byId.set(g.id, g);
  }
  return [...byId.values()]
    .sort((a, b) => messageTime(b) - messageTime(a))
    .slice(0, GALLERY_CAP);
}
