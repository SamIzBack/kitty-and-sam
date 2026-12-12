// Kitty & Sam — app UI. Talks to a backend (Supabase in production,
// in-memory mock with ?mock=1) through one shared interface.

import {
  APP_VERSION, MOODS, moodById, LOVE_KINDS, NOTIFY_TYPES,
  normalisePrefs, mergeMessages, mergeStrokes, applyTodoEvent, sortTodos,
  unreadCount, timeAgo, escapeHtml, formatPairingCode, uuid,
  normalisePoint, denormalisePoint, serialiseStroke, seenState,
  effectiveMood, countdownLabel, dayKey, questionForDay, answersForDay,
  mergeAnswers, mergeGallery,
} from './core.js';
import { CONFIG } from './config.js';
import { MockBackend, MockServer } from './mock-backend.js';
import { SupabaseBackend } from './supabase-backend.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const MOCK = new URLSearchParams(location.search).has('mock');
const LS = {
  session: 'ks-session', prefs: 'ks-prefs', lastRead: 'ks-last-read',
  watermark: 'ks-watermark', mockServer: 'ks-mock-server',
};

const state = {
  backend: null,
  session: null,          // {spaceId, secret, memberId, name}
  members: [],
  messages: [],
  todos: [],
  strokes: [],
  countdown: null,
  answers: [],
  gallery: [],            // meta only; images cached below on demand
  galleryImages: new Map(),
  pairingCode: null,
  prefs: normalisePrefs(JSON.parse(localStorage.getItem(LS.prefs) || 'null')),
  tab: 'home',
  connected: false,
  presence: [],
  seenLoveIds: new Set(),
  lastRead: localStorage.getItem(LS.lastRead) || null,
  watermark: localStorage.getItem(LS.watermark) || null,
  mockChannel: null,
};

const me = () => state.members.find(m => m.id === state.session?.memberId) || null;
const partner = () => state.members.find(m => m.id !== state.session?.memberId) || null;

// ---------------------------------------------------------------- backend
function makeBackend() {
  if (!MOCK) return new SupabaseBackend();
  const server = new MockServer();
  try {
    const raw = localStorage.getItem(LS.mockServer);
    if (raw) {
      const data = JSON.parse(raw);
      server.spaces = new Map(data.spaces);
      server.byCode = new Map(data.byCode);
    }
  } catch { /* fresh mock */ }
  const backend = new MockBackend(server);
  // Persist + tell other tabs after every mutation so two tabs act as
  // two phones in mock mode.
  const save = () => {
    try {
      localStorage.setItem(LS.mockServer, JSON.stringify({
        spaces: [...server.spaces], byCode: [...server.byCode],
      }));
    } catch { /* storage full/blocked: mock still works in-tab */ }
    state.mockChannel?.postMessage('changed');
  };
  for (const method of ['createSpace', 'joinSpace', 'regenerateCode', 'sendMessage',
    'setMood', 'setName', 'addTodo', 'toggleTodo', 'deleteTodo', 'addStroke',
    'deleteStroke', 'clearDoodle', 'savePushSubscription', 'updatePrefs', 'leaveSpace',
    'setCountdown', 'answerQuestion', 'saveGallery', 'deleteGallery']) {
    const orig = backend[method].bind(backend);
    backend[method] = async (...args) => { const r = await orig(...args); save(); return r; };
  }
  if ('BroadcastChannel' in window) {
    state.mockChannel = new BroadcastChannel('ks-mock');
    state.mockChannel.onmessage = async () => {
      try {
        const data = JSON.parse(localStorage.getItem(LS.mockServer) || 'null');
        if (!data) return;
        server.spaces = new Map(data.spaces);
        server.byCode = new Map(data.byCode);
        if (state.session) {
          const snap = await backend.restore(state.session).catch(() => null);
          if (snap) applySnapshot(snap, { live: true });
        }
      } catch { /* ignore */ }
    };
  }
  return backend;
}

// ---------------------------------------------------------------- session
function saveSession() {
  if (state.session) localStorage.setItem(LS.session, JSON.stringify(state.session));
  else localStorage.removeItem(LS.session);
}
function loadSession() {
  try { return JSON.parse(localStorage.getItem(LS.session) || 'null'); }
  catch { return null; }
}
function setWatermark(iso) {
  if (iso && (!state.watermark || iso > state.watermark)) {
    state.watermark = iso;
    localStorage.setItem(LS.watermark, iso);
  }
}

// ---------------------------------------------------------------- toast
let toastTimer = null;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

// ---------------------------------------------------------------- render
function renderAll() {
  renderHome(); renderChat(); renderTodos(); renderSettings(); drawDoodle(); renderBadge(); renderGallery();
}

function renderHome() {
  const p = partner();
  $('#partner-name').textContent = p ? p.name : 'Your partner';
  const moodEl = $('#partner-mood');
  if (!p) {
    moodEl.textContent = 'Waiting for your partner to join…';
  } else if (effectiveMood(p)) {
    const m = moodById(effectiveMood(p));
    moodEl.innerHTML = `${m.emoji} ${escapeHtml(m.label)}` +
      (p.moodUpdatedAt ? `<span class="mood-when">${escapeHtml(p.name)} set this ${timeAgo(p.moodUpdatedAt)}</span>` : '');
  } else {
    moodEl.textContent = `${p.name} hasn't set a mood` + (p.mood ? ' (last one cleared after 9 hours)' : ' yet');
  }
  $('#partner-presence').hidden = !(p && state.presence.includes(p.id));

  const showPairing = !p && state.pairingCode;
  $('#pairing-box').hidden = !showPairing;
  if (showPairing) $('#pairing-code').textContent = formatPairingCode(state.pairingCode);

  const myMood = effectiveMood(me());
  $$('#mood-grid .mood-btn').forEach(btn => {
    btn.classList.toggle('selected', btn.dataset.mood === myMood);
    btn.setAttribute('aria-pressed', String(btn.dataset.mood === myMood));
  });

  renderCountdown();
  renderQuestion();

  const love = state.messages.filter(m => m.kind === 'love').slice(-5).reverse();
  $('#recent-love-card').hidden = love.length === 0;
  $('#recent-love').innerHTML = love.map(m => {
    const who = m.senderId === state.session.memberId ? 'You' : (partner()?.name || 'Partner');
    const kind = LOVE_KINDS[m.loveKind] || LOVE_KINDS.heart;
    return `<li>${kind.emoji} ${escapeHtml(who)} ${m.senderId === state.session.memberId ? 'sent a ' + kind.label.toLowerCase() : kind.verb}
      <span class="when">· ${timeAgo(m.createdAt)}</span></li>`;
  }).join('');
}

function renderChat() {
  const list = $('#chat-list');
  const wasNearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 160;
  const receipt = state.session
    ? seenState(state.messages, state.session.memberId, partner()?.lastSeenAt)
    : null;
  const receiptHtml = (m) => (receipt && m.id === receipt.messageId)
    ? `<span class="bubble-receipt">${receipt.seen ? 'Seen ✓✓' : 'Sent ✓'}</span>` : '';
  list.innerHTML = state.messages.map(m => {
    const mine = m.senderId === state.session.memberId;
    if (m.kind === 'love') {
      const kind = LOVE_KINDS[m.loveKind] || LOVE_KINDS.heart;
      const text = mine ? `You sent a ${kind.label.toLowerCase()} ${kind.emoji}`
                        : `${partner()?.name || 'Partner'} ${kind.verb} ${kind.emoji}`;
      return `<div class="bubble love${mine ? ' mine' : ''}${m.pending ? ' pending' : ''}">${escapeHtml(text)}
        <span class="bubble-when">${timeAgo(m.createdAt)}</span>${receiptHtml(m)}</div>`;
    }
    return `<div class="bubble${mine ? ' mine' : ''}${m.pending ? ' pending' : ''}">${escapeHtml(m.body || '')}
      <span class="bubble-when">${timeAgo(m.createdAt)}</span>${receiptHtml(m)}</div>`;
  }).join('') || '<p class="empty-note">No messages yet — say hello 💜</p>';
  if (wasNearBottom || state.tab === 'chat') {
    requestAnimationFrame(() => window.scrollTo(0, document.body.scrollHeight));
  }
}

function renderBadge() {
  const n = state.session ? unreadCount(state.messages, state.session.memberId, state.lastRead) : 0;
  const badge = $('#chat-badge');
  badge.hidden = n === 0 || state.tab === 'chat';
  badge.textContent = n > 9 ? '9+' : String(n);
}

function renderTodos() {
  const list = $('#todo-list');
  $('#todo-empty').hidden = state.todos.length > 0;
  list.innerHTML = state.todos.map(t => {
    const by = t.createdBy === state.session.memberId ? 'You' : (partner()?.name || 'Partner');
    const doneBy = t.done
      ? ` · done by ${t.doneBy === state.session.memberId ? 'you' : (partner()?.name || 'partner')}` : '';
    return `<li class="todo-item${t.done ? ' done' : ''}">
      <button class="todo-check" data-toggle="${t.id}" aria-label="Mark ${t.done ? 'not done' : 'done'}">${t.done ? '✓' : ''}</button>
      <div class="todo-main">
        <div class="todo-title">${escapeHtml(t.title)}</div>
        <div class="todo-meta">Added by ${escapeHtml(by)}${doneBy}</div>
      </div>
      <button class="todo-delete" data-delete="${t.id}" aria-label="Delete">🗑</button>
    </li>`;
  }).join('');
}

const NOTIFY_LABELS = {
  love: '💜 Hugs, kisses & hearts',
  chat: '💬 Chat messages',
  mood: '😊 Mood changes',
  todo: '✅ To-do list updates',
  doodle: '🎨 Doodle started',
  seen: '👀 Message seen',
  question: '💬 Daily question answered',
};

function renderSettings() {
  if (!state.session) return;
  const nameInput = $('#settings-name');
  if (document.activeElement !== nameInput) nameInput.value = me()?.name || state.session.name || '';
  $('#settings-code').textContent = state.pairingCode ? formatPairingCode(state.pairingCode) : '— — —';
  $$('#notify-toggles input[type=checkbox]').forEach(cb => {
    cb.checked = !!state.prefs[cb.dataset.notify];
  });
  $('#version-line').textContent = `Kitty & Sam v${APP_VERSION}${MOCK ? ' · demo mode' : ''}`;
}

function renderConnection() {
  const dot = $('#conn-dot');
  dot.className = 'conn-dot ' + (state.connected ? 'on' : 'off');
  $('#conn-text').textContent = state.connected ? 'Connected' : 'Reconnecting…';
}

// ---------------------------------------------------------------- state in
function applySnapshot(snap, { live = false } = {}) {
  state.members = snap.members || state.members;
  const before = new Set(state.messages.map(m => m.id));
  state.messages = mergeMessages(state.messages, snap.messages || []);
  state.todos = sortTodos(snap.todos?.length ? snap.todos : state.todos);
  if (snap.strokes) state.strokes = mergeStrokes(state.strokes, snap.strokes);
  if (snap.pairingCode !== undefined) state.pairingCode = snap.pairingCode;
  if (snap.countdown !== undefined) state.countdown = snap.countdown;
  if (snap.answers) state.answers = mergeAnswers(state.answers, snap.answers);
  if (snap.gallery) state.gallery = mergeGallery(state.gallery, snap.gallery);
  for (const m of state.messages) setWatermark(m.createdAt);
  if (live) {
    for (const m of state.messages) {
      if (!before.has(m.id)) maybeCelebrateLove(m);
    }
  } else {
    for (const m of state.messages) state.seenLoveIds.add(m.id);
  }
  renderAll();
}

function maybeCelebrateLove(message) {
  if (message.kind !== 'love') return;
  if (message.senderId === state.session.memberId) return;
  if (state.seenLoveIds.has(message.id)) return;
  state.seenLoveIds.add(message.id);
  showLoveOverlay(message);
}

function showLoveOverlay(message) {
  const kind = LOVE_KINDS[message.loveKind] || LOVE_KINDS.heart;
  $('#love-overlay-emoji').textContent = kind.emoji;
  $('#love-overlay-text').textContent = `${partner()?.name || 'Your partner'} ${kind.verb}!`;
  $('#love-overlay').hidden = false;
  spawnFloatingHearts();
  if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
}

function spawnFloatingHearts() {
  for (let i = 0; i < 8; i++) {
    const el = document.createElement('div');
    el.className = 'floating-heart';
    el.textContent = ['💜', '💗', '💖'][i % 3];
    el.style.left = `${8 + Math.random() * 84}vw`;
    el.style.bottom = '12vh';
    el.style.animationDelay = `${Math.random() * 0.7}s`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }
}

async function catchUp() {
  if (!state.session) return;
  try {
    const snap = await state.backend.fetchSince(state.session, state.watermark);
    applySnapshot(snap, { live: true });
  } catch { /* still offline; next reconnect retries */ }
}

function subscribe() {
  state.backend.subscribe(state.session, {
    onConnection(status) {
      const was = state.connected;
      state.connected = status === 'connected';
      renderConnection();
      if (state.connected && !was) catchUp();
    },
    onPresence(memberIds) {
      state.presence = memberIds;
      renderHome();
    },
    onMessage(message) {
      state.messages = mergeMessages(state.messages, [message]);
      setWatermark(message.createdAt);
      maybeCelebrateLove(message);
      renderChat(); renderHome(); renderBadge();
      if (state.tab === 'chat') markChatRead();
    },
    onMood(member) {
      state.members = state.members.map(m => m.id === member.id ? { ...m, ...member } : m);
      renderHome();
    },
    onMember(members) {
      state.members = members;
      renderAll();
    },
    onSeen({ memberId, lastSeenAt }) {
      state.members = state.members.map(m =>
        m.id === memberId ? { ...m, lastSeenAt } : m);
      renderChat();
    },
    onTodo(event) {
      state.todos = applyTodoEvent(state.todos, event);
      renderTodos();
    },
    onStroke(stroke) {
      state.strokes = mergeStrokes(state.strokes, [stroke]);
      drawDoodle();
    },
    onStrokeDelete(strokeId) {
      state.strokes = state.strokes.filter(s => s.id !== strokeId);
      drawDoodle();
    },
    onCountdown(countdown) {
      state.countdown = countdown;
      renderCountdown();
    },
    onAnswer(answer) {
      state.answers = mergeAnswers(state.answers, [answer]);
      renderQuestion();
    },
    onGallery(item) {
      state.gallery = mergeGallery(state.gallery, [item]);
      renderGallery();
      toast('A doodle was saved to your gallery 🖼️');
    },
    onGalleryDelete(galleryId) {
      state.gallery = state.gallery.filter(g => g.id !== galleryId);
      state.galleryImages.delete(galleryId);
      renderGallery();
    },
    onClear() {
      state.strokes = [];
      drawDoodle();
      toast('Doodle cleared');
    },
  });
}

let lastMarkedSeenFor = null;
function markChatRead() {
  const prevRead = state.lastRead;
  state.lastRead = new Date().toISOString();
  localStorage.setItem(LS.lastRead, state.lastRead);
  renderBadge();
  if (!state.session || !state.backend?.markSeen) return;
  const partnerMsgs = state.messages.filter(
    m => m.senderId !== state.session.memberId && !m.pending);
  if (!partnerMsgs.length) return;
  const latest = partnerMsgs[partnerMsgs.length - 1];
  if (lastMarkedSeenFor === latest.id) return;
  const firstTimeSeeing = !prevRead ||
    new Date(latest.createdAt).getTime() > new Date(prevRead).getTime();
  lastMarkedSeenFor = latest.id;
  state.backend.markSeen(state.session).then(() => {
    if (firstTimeSeeing) {
      notifyPartner('seen', 'Kitty & Sam 👀',
        `${state.session.name || 'Your partner'} saw your message`, 'seen');
    }
  }).catch(() => { lastMarkedSeenFor = null; });
}

// ---------------------------------------------------------------- actions
async function notifyPartner(type, title, body, tag) {
  // Fire-and-forget: a failed push must never block the sender.
  state.backend.notify(state.session, { type, title, body, tag }).catch(() => {});
}

async function sendLove(kind) {
  const optimistic = {
    id: uuid(), senderId: state.session.memberId, kind: 'love', loveKind: kind,
    body: null, createdAt: new Date().toISOString(), pending: true,
  };
  state.messages = mergeMessages(state.messages, [optimistic]);
  state.seenLoveIds.add(optimistic.id);
  renderHome(); renderChat();
  $('#love-status').textContent = `Sending ${LOVE_KINDS[kind].label.toLowerCase()}…`;
  try {
    const saved = await state.backend.sendMessage(state.session, { kind: 'love', loveKind: kind });
    state.messages = mergeMessages(
      state.messages.filter(m => m.id !== optimistic.id), [saved]);
    setWatermark(saved.createdAt);
    $('#love-status').textContent = `${LOVE_KINDS[kind].emoji} Sent!`;
    const myName = me()?.name || 'Your partner';
    notifyPartner('love', 'Kitty & Sam 💜',
      `${myName} ${LOVE_KINDS[kind].verb} ${LOVE_KINDS[kind].emoji}`, 'love');
  } catch {
    state.messages = state.messages.filter(m => m.id !== optimistic.id);
    $('#love-status').textContent = 'Could not send — check your connection and try again.';
  }
  renderHome(); renderChat();
}

async function sendChat(text) {
  const optimistic = {
    id: uuid(), senderId: state.session.memberId, kind: 'chat', loveKind: null,
    body: text, createdAt: new Date().toISOString(), pending: true,
  };
  state.messages = mergeMessages(state.messages, [optimistic]);
  renderChat(); markChatRead();
  try {
    const saved = await state.backend.sendMessage(state.session, { kind: 'chat', body: text });
    state.messages = mergeMessages(
      state.messages.filter(m => m.id !== optimistic.id), [saved]);
    setWatermark(saved.createdAt);
    const myName = me()?.name || 'Your partner';
    notifyPartner('chat', `💬 ${myName}`,
      text.length > 90 ? text.slice(0, 90) + '…' : text, 'chat');
  } catch {
    toast('Message could not send — check your connection.');
    state.messages = state.messages.filter(m => m.id !== optimistic.id);
  }
  renderChat();
}

async function setMood(moodId) {
  const prev = me()?.mood;
  state.members = state.members.map(m =>
    m.id === state.session.memberId ? { ...m, mood: moodId, moodUpdatedAt: new Date().toISOString() } : m);
  renderHome();
  try {
    await state.backend.setMood(state.session, moodId);
    const m = moodById(moodId);
    if (m && prev !== moodId) {
      notifyPartner('mood', 'Kitty & Sam',
        `${me()?.name || 'Your partner'} is feeling ${m.label.toLowerCase()} ${m.emoji}`, 'mood');
    }
  } catch {
    toast('Mood could not save — check your connection.');
  }
}

// ---------------------------------------------------------------- doodle
const DOODLE_COLORS = ['#5f4491', '#e882aa', '#e05252', '#f2a541', '#3d9b6e', '#3a86c8', '#3d2c52'];
const DOODLE_SIZES = [0.006, 0.012, 0.024]; // normalised to canvas width
const doodle = {
  color: DOODLE_COLORS[0], size: DOODLE_SIZES[1], eraser: false,
  drawing: false, points: [], groupId: null, lastSentAt: 0, sentCount: 0,
  ownGroups: [], notifiedThisSession: false,
};

function canvasCtx() {
  const canvas = $('#doodle-canvas');
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(rect.width * dpr);
  const h = Math.round(rect.height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w; canvas.height = h;
  }
  return { canvas, ctx: canvas.getContext('2d'), w, h, rect };
}

function drawStroke(ctx, stroke, w, h) {
  if (!stroke.points?.length) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(1, stroke.width * w);
  if (stroke.erase) {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0,0,0,1)';
  } else {
    ctx.strokeStyle = stroke.color;
  }
  ctx.beginPath();
  stroke.points.forEach((p, i) => {
    const { x, y } = denormalisePoint(p, w, h);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  if (stroke.points.length === 1) {
    const { x, y } = denormalisePoint(stroke.points[0], w, h);
    ctx.lineTo(x + 0.1, y + 0.1);
  }
  ctx.stroke();
  ctx.restore();
}

function drawDoodle() {
  if (!state.session || state.tab !== 'doodle') return;
  const { ctx, w, h } = canvasCtx();
  ctx.clearRect(0, 0, w, h);
  for (const stroke of state.strokes) drawStroke(ctx, stroke, w, h);
  if (doodle.drawing && doodle.points.length) {
    drawStroke(ctx, {
      color: doodle.color, width: doodle.size, erase: doodle.eraser,
      points: doodle.points,
    }, w, h);
  }
}

async function flushDoodleChunk(final = false) {
  const fresh = doodle.points.slice(doodle.sentCount);
  if (!fresh.length) return;
  // Include the previous point so chunks join up without gaps.
  const chunkPoints = doodle.sentCount > 0
    ? [doodle.points[doodle.sentCount - 1], ...fresh] : fresh;
  doodle.sentCount = doodle.points.length;
  const stroke = serialiseStroke({
    id: uuid(), authorId: state.session.memberId, groupId: doodle.groupId,
    color: doodle.color, width: doodle.eraser ? doodle.size * 2.5 : doodle.size,
    erase: doodle.eraser, points: chunkPoints,
    createdAt: new Date().toISOString(),
  });
  stroke.groupId = doodle.groupId;
  state.strokes = mergeStrokes(state.strokes, [stroke]);
  try {
    const saved = await state.backend.addStroke(state.session, stroke);
    state.strokes = mergeStrokes(state.strokes, [{ ...saved, groupId: doodle.groupId }]);
  } catch { /* kept locally; partner catches up on next sync if it saved */ }
  if (final) drawDoodle();
}

function initDoodle() {
  const colorsEl = $('#doodle-colors');
  colorsEl.innerHTML = DOODLE_COLORS.map(c =>
    `<button class="swatch${c === doodle.color ? ' selected' : ''}" data-color="${c}"
       style="background:${c}" aria-label="Colour ${c}"></button>`).join('');
  colorsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-color]');
    if (!btn) return;
    doodle.color = btn.dataset.color;
    doodle.eraser = false;
    $('#btn-eraser').setAttribute('aria-pressed', 'false');
    $$('#doodle-colors .swatch').forEach(s => s.classList.toggle('selected', s === btn));
  });

  const sizesEl = $('#doodle-sizes');
  sizesEl.innerHTML = DOODLE_SIZES.map((s, i) =>
    `<button class="size-btn${s === doodle.size ? ' selected' : ''}" data-size="${s}"
       aria-label="Brush size ${i + 1}"><span class="dot" style="width:${6 + i * 6}px;height:${6 + i * 6}px"></span></button>`).join('');
  sizesEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-size]');
    if (!btn) return;
    doodle.size = Number(btn.dataset.size);
    $$('#doodle-sizes .size-btn').forEach(s => s.classList.toggle('selected', s === btn));
  });

  $('#btn-eraser').addEventListener('click', () => {
    doodle.eraser = !doodle.eraser;
    $('#btn-eraser').setAttribute('aria-pressed', String(doodle.eraser));
  });

  $('#btn-undo').addEventListener('click', async () => {
    const groupId = doodle.ownGroups[doodle.ownGroups.length - 1];
    if (!groupId) { toast('Nothing of yours to undo'); return; }
    doodle.ownGroups.pop();
    const mine = state.strokes.filter(s => s.groupId === groupId);
    state.strokes = state.strokes.filter(s => s.groupId !== groupId);
    drawDoodle();
    for (const s of mine) {
      try { await state.backend.deleteStroke(state.session, s.id); } catch { /* ignore */ }
    }
  });

  $('#btn-clear').addEventListener('click', async () => {
    if (!confirm('Clear the whole doodle for both of you?')) return;
    state.strokes = [];
    doodle.ownGroups = [];
    drawDoodle();
    try { await state.backend.clearDoodle(state.session); }
    catch { toast('Could not clear — check your connection.'); }
  });

  const canvas = $('#doodle-canvas');
  const pos = (e) => {
    const rect = canvas.getBoundingClientRect();
    return normalisePoint(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
  };
  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    doodle.drawing = true;
    doodle.points = [pos(e)];
    doodle.groupId = uuid();
    doodle.sentCount = 0;
    doodle.lastSentAt = Date.now();
    drawDoodle();
    if (!doodle.notifiedThisSession) {
      doodle.notifiedThisSession = true;
      notifyPartner('doodle', 'Kitty & Sam 🎨',
        `${me()?.name || 'Your partner'} started doodling — come and draw together!`, 'doodle');
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!doodle.drawing) return;
    e.preventDefault();
    doodle.points.push(pos(e));
    drawDoodle();
    // Stream chunks so the partner sees the line grow live.
    if (Date.now() - doodle.lastSentAt > 150 || doodle.points.length - doodle.sentCount > 24) {
      doodle.lastSentAt = Date.now();
      flushDoodleChunk();
    }
  });
  const endStroke = async (e) => {
    if (!doodle.drawing) return;
    doodle.drawing = false;
    doodle.ownGroups.push(doodle.groupId);
    await flushDoodleChunk(true);
    doodle.points = [];
    doodle.sentCount = 0;
  };
  canvas.addEventListener('pointerup', endStroke);
  canvas.addEventListener('pointercancel', endStroke);
  window.addEventListener('resize', drawDoodle);
}


// ---------------------------------------------------------------- v1.2 extras
function renderCountdown() {
  const body = $('#countdown-body');
  if (!body) return;
  const form = $('#countdown-form');
  if (!form.hidden) return; // don't clobber while editing
  const cd = state.countdown;
  if (!cd || !cd.at) {
    body.innerHTML = `<p class="countdown-unset">Nothing set yet. Pick a date you are
      both looking forward to — next time you see each other, maybe?</p>
      <button id="countdown-edit" class="btn btn-secondary">Set a countdown</button>`;
  } else {
    const when = new Date(cd.at).toLocaleDateString('en-GB',
      { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    body.innerHTML = `<div class="countdown-big">${escapeHtml(countdownLabel(cd.at))}</div>
      <p class="countdown-title">${escapeHtml(cd.title || 'Seeing each other')} · ${escapeHtml(when)}</p>
      <button id="countdown-edit" class="btn btn-secondary">Change</button>`;
  }
  $('#countdown-edit')?.addEventListener('click', () => {
    $('#countdown-title').value = state.countdown?.title || '';
    $('#countdown-date').value = state.countdown?.at
      ? String(state.countdown.at).slice(0, 10) : '';
    form.hidden = false;
    body.innerHTML = '';
  });
}

function renderQuestion() {
  const textEl = $('#question-text');
  if (!textEl || !state.session) return;
  const day = dayKey();
  textEl.textContent = questionForDay(day);
  const { mine, partner: theirs, partnerVisible } =
    answersForDay(state.answers, day, state.session.memberId);
  const partnerName = partner()?.name || 'Your partner';
  let html = '';
  if (mine) {
    html += `<div class="answer-box"><span class="answer-who">You</span>${escapeHtml(mine.answer)}</div>`;
  }
  if (partnerVisible) {
    html += `<div class="answer-box"><span class="answer-who">${escapeHtml(partnerName)}</span>${escapeHtml(theirs.answer)}</div>`;
  } else if (theirs && !mine) {
    html += `<p class="answer-waiting">${escapeHtml(partnerName)} has answered — answer to see theirs 💜</p>`;
  } else if (mine && !theirs) {
    html += `<p class="answer-waiting">Waiting for ${escapeHtml(partnerName)} to answer…</p>`;
  }
  $('#question-answers').innerHTML = html;
  const input = $('#question-input');
  if (document.activeElement !== input) input.value = mine?.answer || '';
  $('#question-form button[type=submit]').textContent =
    mine ? 'Update my answer' : 'Answer';
}

function galleryDateLabel(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) +
    ' · ' + d.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit' });
}

function renderGallery() {
  const grid = $('#gallery-grid');
  if (!grid || !state.session) return;
  $('#gallery-empty').hidden = state.gallery.length > 0;
  grid.innerHTML = state.gallery.map(g => {
    const img = state.galleryImages.get(g.id);
    const who = g.authorId === state.session.memberId
      ? 'You' : (partner()?.name || 'Partner');
    return `<button class="gallery-item" data-gallery="${g.id}"
        aria-label="Saved doodle by ${escapeHtml(who)}">
      ${img ? `<img src="${img}" alt="">` : '<span class="gallery-when">🎨 loading…</span>'}
      <span class="gallery-when">${escapeHtml(who)} · ${escapeHtml(galleryDateLabel(g.createdAt))}</span>
    </button>`;
  }).join('');
}

let galleryLoading = false;
async function loadGalleryImages() {
  if (!state.session || galleryLoading) return;
  const missing = state.gallery
    .filter(g => !state.galleryImages.has(g.id)).map(g => g.id);
  if (!missing.length) { renderGallery(); return; }
  galleryLoading = true;
  try {
    const rows = await state.backend.galleryImages(state.session, missing);
    for (const row of rows || []) state.galleryImages.set(row.id, row.image);
  } catch { /* gallery images retry next time the tab opens */ }
  galleryLoading = false;
  renderGallery();
}

// Snapshot the current doodle at a modest size so gallery storage and
// mobile data stay small (440px wide JPEG, white background).
function doodleSnapshot() {
  const w = 440;
  const h = Math.round(w * 1.15);
  const off = document.createElement('canvas');
  off.width = w; off.height = h;
  const ctx = off.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  for (const stroke of state.strokes) {
    if (stroke.erase) {
      // Eraser on a white snapshot = paint white.
      drawStroke(ctx, { ...stroke, erase: false, color: '#ffffff' }, w, h);
    } else {
      drawStroke(ctx, stroke, w, h);
    }
  }
  return off.toDataURL('image/jpeg', 0.72);
}

let galleryOverlayId = null;
function initExtras() {
  $('#countdown-cancel').addEventListener('click', () => {
    $('#countdown-form').hidden = true;
    renderCountdown();
  });
  $('#countdown-clear').addEventListener('click', async () => {
    try {
      state.countdown = await state.backend.setCountdown(state.session, null, null);
      $('#countdown-form').hidden = true;
      renderCountdown();
      toast('Countdown cleared');
    } catch { toast('Could not clear — check your connection.'); }
  });
  $('#countdown-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const date = $('#countdown-date').value;
    if (!date) { toast('Pick a date first'); return; }
    const title = $('#countdown-title').value.trim() || 'Seeing each other';
    try {
      state.countdown = await state.backend.setCountdown(
        state.session, title, date + 'T00:00:00');
      $('#countdown-form').hidden = true;
      renderCountdown();
      toast('Countdown set ⏳');
    } catch { toast('Could not save — check your connection.'); }
  });

  $('#question-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#question-input').value.trim();
    if (!text) return;
    const day = dayKey();
    const already = answersForDay(state.answers, day, state.session.memberId).mine;
    try {
      const saved = await state.backend.answerQuestion(state.session, day, text);
      state.answers = mergeAnswers(state.answers, [saved]);
      renderQuestion();
      if (!already) {
        notifyPartner('question', 'Kitty & Sam 💬',
          `${me()?.name || 'Your partner'} answered today's question — answer to see theirs`,
          'question');
      }
      toast('Answer saved 💜');
    } catch { toast('Could not save your answer — check your connection.'); }
  });

  $('#btn-save-gallery').addEventListener('click', async () => {
    if (!state.strokes.length) { toast('Draw something first 🎨'); return; }
    try {
      const image = doodleSnapshot();
      const item = await state.backend.saveGallery(state.session, image);
      state.galleryImages.set(item.id, image);
      state.gallery = mergeGallery(state.gallery, [item]);
      renderGallery();
      toast('Saved to your gallery 🖼️');
    } catch { toast('Could not save — check your connection.'); }
  });

  $('#gallery-grid').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-gallery]');
    if (!btn) return;
    galleryOverlayId = btn.dataset.gallery;
    if (!state.galleryImages.has(galleryOverlayId)) await loadGalleryImages();
    const img = state.galleryImages.get(galleryOverlayId);
    if (!img) { toast('That doodle could not load — try again.'); return; }
    const item = state.gallery.find(g => g.id === galleryOverlayId);
    const who = item?.authorId === state.session.memberId
      ? 'You' : (partner()?.name || 'Partner');
    $('#gallery-overlay-img').src = img;
    $('#gallery-overlay-meta').textContent =
      `${who} · ${item ? galleryDateLabel(item.createdAt) : ''}`;
    $('#gallery-overlay').hidden = false;
  });
  $('#gallery-overlay-close').addEventListener('click', () => {
    $('#gallery-overlay').hidden = true;
  });
  $('#gallery-overlay-delete').addEventListener('click', async () => {
    if (!galleryOverlayId) return;
    if (!confirm('Delete this saved doodle for both of you?')) return;
    try {
      await state.backend.deleteGallery(state.session, galleryOverlayId);
      state.gallery = state.gallery.filter(g => g.id !== galleryOverlayId);
      state.galleryImages.delete(galleryOverlayId);
      $('#gallery-overlay').hidden = true;
      renderGallery();
      toast('Doodle deleted');
    } catch { toast('Could not delete — check your connection.'); }
  });

  // Keep countdown + mood expiry honest while the app sits open.
  setInterval(() => { if (state.session) renderHome(); }, 60000);
}

// ---------------------------------------------------------------- push
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replaceAll('-', '+').replaceAll('_', '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches ||
  window.navigator.standalone === true;

async function refreshPushStatus() {
  const el = $('#push-status');
  const btn = $('#btn-enable-push');
  if (MOCK) {
    el.textContent = 'Demo mode: notifications are simulated, nothing is sent.';
    btn.hidden = true;
    return;
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    el.textContent = isIOS
      ? 'On iPhone, notifications work once the app is added to your Home Screen (see Install below).'
      : 'This browser does not support notifications.';
    btn.hidden = true;
    return;
  }
  if (isIOS && !isStandalone) {
    el.textContent = 'First add the app to your Home Screen (see Install below), open it from there, then turn notifications on.';
    btn.hidden = true;
    return;
  }
  if (Notification.permission === 'denied') {
    el.textContent = 'Notifications are blocked in your phone settings for this app. Allow them there, then come back.';
    btn.hidden = true;
    return;
  }
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
  if (sub && Notification.permission === 'granted') {
    el.textContent = 'Notifications are on for this phone. 💜';
    btn.textContent = 'Re-check notifications';
    btn.hidden = false;
  } else {
    el.textContent = 'Notifications are off. Turn them on so hugs and messages reach your lock screen.';
    btn.textContent = 'Turn on notifications';
    btn.hidden = false;
  }
}

async function enablePush() {
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      toast('Notifications not allowed — you can change this in phone settings.');
      refreshPushStatus();
      return;
    }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(CONFIG.vapidPublicKey),
      });
    }
    await state.backend.savePushSubscription(state.session, sub.toJSON(), state.prefs);
    toast('Notifications on 💜');
  } catch (e) {
    toast('Could not turn notifications on. ' + (isIOS ? 'Make sure the app is on your Home Screen.' : ''));
  }
  refreshPushStatus();
}

function renderInstallHelp() {
  const el = $('#install-help');
  if (isStandalone) {
    el.innerHTML = '<p class="fineprint">Installed — you are using the app from your Home Screen. 💜</p>';
  } else if (isIOS) {
    el.innerHTML = `<ol>
      <li>Tap the <strong>Share</strong> button in Safari (the square with an arrow).</li>
      <li>Tap <strong>Add to Home Screen</strong>, then <strong>Add</strong>.</li>
      <li>Open <strong>Kitty &amp; Sam</strong> from your Home Screen.</li>
      <li>Go to Settings here and tap <strong>Turn on notifications</strong>.</li>
    </ol>
    <p class="fineprint">On iPhone this step is what makes lock-screen notifications work.</p>`;
  } else {
    el.innerHTML = `<ol>
      <li>Tap the <strong>⋮ menu</strong> in Chrome.</li>
      <li>Tap <strong>Add to Home screen</strong> (or <strong>Install app</strong>).</li>
      <li>Open <strong>Kitty &amp; Sam</strong> from your Home Screen.</li>
      <li>Go to Settings here and tap <strong>Turn on notifications</strong>.</li>
    </ol>`;
  }
}

// ---------------------------------------------------------------- settings
function initSettings() {
  $('#notify-toggles').innerHTML = NOTIFY_TYPES.map(type => `
    <div class="toggle-row">
      <span>${NOTIFY_LABELS[type]}</span>
      <label class="switch">
        <input type="checkbox" data-notify="${type}" ${state.prefs[type] ? 'checked' : ''}>
        <span class="track"></span>
      </label>
    </div>`).join('');
  $('#notify-toggles').addEventListener('change', async (e) => {
    const type = e.target.dataset.notify;
    if (!type) return;
    state.prefs = normalisePrefs({ ...state.prefs, [type]: e.target.checked });
    localStorage.setItem(LS.prefs, JSON.stringify(state.prefs));
    try { await state.backend.updatePrefs(state.session, state.prefs); } catch { /* saved locally */ }
  });

  $('#btn-enable-push').addEventListener('click', enablePush);

  $('#btn-save-name').addEventListener('click', async () => {
    const name = $('#settings-name').value.trim();
    if (!name) return;
    try {
      await state.backend.setName(state.session, name);
      state.session.name = name;
      saveSession();
      state.members = state.members.map(m =>
        m.id === state.session.memberId ? { ...m, name } : m);
      renderAll();
      toast('Name saved');
    } catch { toast('Could not save name — check your connection.'); }
  });

  const copyCode = async () => {
    if (!state.pairingCode) { toast('No active code — make a fresh one first.'); return; }
    try {
      await navigator.clipboard.writeText(formatPairingCode(state.pairingCode));
      toast('Pairing code copied');
    } catch { toast(`Code: ${formatPairingCode(state.pairingCode)}`); }
  };
  $('#btn-copy-code').addEventListener('click', copyCode);
  $('#btn-copy-code-2').addEventListener('click', copyCode);

  $('#btn-regen-code').addEventListener('click', async () => {
    try {
      state.pairingCode = await state.backend.regenerateCode(state.session);
      renderAll();
      toast('Fresh pairing code ready');
    } catch { toast('Could not make a code — check your connection.'); }
  });

  $('#btn-leave').addEventListener('click', async () => {
    if (!confirm('Leave this space on this phone? You would need a fresh pairing code to come back.')) return;
    try { await state.backend.leaveSpace(state.session); } catch { /* leave locally anyway */ }
    state.session = null;
    saveSession();
    localStorage.removeItem(LS.watermark);
    location.reload();
  });
}

// ---------------------------------------------------------------- onboarding
function onboardError(text) {
  const el = $('#onboard-error');
  el.textContent = text || '';
  el.hidden = !text;
}

async function enterSpace(result, name) {
  state.session = {
    spaceId: result.spaceId, secret: result.secret,
    memberId: result.member.id, name: result.member.name || name,
  };
  state.pairingCode = result.pairingCode || null;
  saveSession();
  await startApp();
}

function initOnboarding() {
  $('#btn-create').addEventListener('click', async () => {
    const name = $('#onboard-name').value.trim() || 'Sam';
    onboardError('');
    $('#btn-create').disabled = true;
    try {
      const result = await state.backend.createSpace(name);
      await enterSpace(result, name);
      toast('Your space is ready — share the pairing code 💜');
    } catch (e) {
      onboardError(e.message || 'Could not create the space. Check your connection.');
    } finally { $('#btn-create').disabled = false; }
  });

  $('#btn-join').addEventListener('click', async () => {
    const name = $('#onboard-name').value.trim() || 'Kitty';
    const code = $('#onboard-code').value;
    onboardError('');
    $('#btn-join').disabled = true;
    try {
      const result = await state.backend.joinSpace(code, name);
      await enterSpace(result, name);
      toast('You are in! 💜');
    } catch (e) {
      onboardError(e.message || 'Could not join. Check the code and your connection.');
    } finally { $('#btn-join').disabled = false; }
  });
}

// ---------------------------------------------------------------- tabs
function switchTab(tab) {
  state.tab = tab;
  $$('#tabbar .tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  for (const name of ['home', 'chat', 'doodle', 'todo', 'settings']) {
    $(`#view-${name}`).hidden = name !== tab;
  }
  if (tab === 'chat') { markChatRead(); renderChat(); }
  if (tab === 'doodle') { requestAnimationFrame(drawDoodle); loadGalleryImages(); }
  if (tab === 'settings') { renderSettings(); refreshPushStatus(); }
  renderBadge();
}

// ---------------------------------------------------------------- start
async function startApp() {
  $('#view-onboard').hidden = true;
  $('#shell').hidden = false;
  switchTab('home');
  const snap = await state.backend.restore(state.session);
  applySnapshot(snap);
  subscribe();
  renderConnection();
  // If notifications were already granted, refresh the stored subscription
  // so a rotated endpoint never silently stops hugs arriving.
  if (!MOCK && 'serviceWorker' in navigator && Notification.permission === 'granted') {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) await state.backend.savePushSubscription(state.session, sub.toJSON(), state.prefs);
    } catch { /* non-fatal */ }
  }
}

function init() {
  state.backend = makeBackend();

  // Mood picker
  $('#mood-grid').innerHTML = MOODS.map(m =>
    `<button class="mood-btn" data-mood="${m.id}" aria-pressed="false">
       <span class="mood-emoji">${m.emoji}</span><span>${m.label}</span>
     </button>`).join('');
  $('#mood-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mood]');
    if (btn) setMood(btn.dataset.mood);
  });

  $$('.love-btn').forEach(btn =>
    btn.addEventListener('click', () => sendLove(btn.dataset.love)));
  $('#love-overlay-close').addEventListener('click', () => {
    $('#love-overlay').hidden = true;
  });

  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    sendChat(text);
  });

  $('#todo-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#todo-input');
    const title = input.value.trim();
    if (!title) return;
    input.value = '';
    try {
      const todo = await state.backend.addTodo(state.session, title);
      state.todos = applyTodoEvent(state.todos, { type: 'todo', todo });
      renderTodos();
      notifyPartner('todo', 'Kitty & Sam ✅',
        `${me()?.name || 'Your partner'} added: ${title}`, 'todo');
    } catch { toast('Could not add — check your connection.'); }
  });

  $('#todo-list').addEventListener('click', async (e) => {
    const toggleBtn = e.target.closest('[data-toggle]');
    const deleteBtn = e.target.closest('[data-delete]');
    if (toggleBtn) {
      try {
        const todo = await state.backend.toggleTodo(state.session, toggleBtn.dataset.toggle);
        state.todos = applyTodoEvent(state.todos, { type: 'todo', todo });
        renderTodos();
        if (todo.done) {
          notifyPartner('todo', 'Kitty & Sam ✅',
            `${me()?.name || 'Your partner'} ticked off: ${todo.title}`, 'todo');
        }
      } catch { toast('Could not update — check your connection.'); }
    } else if (deleteBtn) {
      try {
        await state.backend.deleteTodo(state.session, deleteBtn.dataset.delete);
        state.todos = applyTodoEvent(state.todos,
          { type: 'todo-delete', todo: { id: deleteBtn.dataset.delete } });
        renderTodos();
      } catch { toast('Could not delete — check your connection.'); }
    }
  });

  $$('#tabbar .tab').forEach(btn =>
    btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

  initDoodle();
  initExtras();
  initSettings();
  initOnboarding();
  renderInstallHelp();

  // Resync when the phone comes back to the foreground (backgrounded apps
  // lose connections silently — never trust a stale screen).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') catchUp();
  });
  window.addEventListener('focus', catchUp);
  window.addEventListener('online', catchUp);

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* shell still works */ });
  }

  state.session = loadSession();
  if (state.session) {
    startApp().catch(() => {
      // Stored session no longer valid (space gone / re-paired elsewhere).
      $('#shell').hidden = true;
      $('#view-onboard').hidden = false;
      onboardError('Your saved space could not be opened. Create a new one or join with a fresh code.');
    });
  } else {
    $('#view-onboard').hidden = false;
  }
}

init();
