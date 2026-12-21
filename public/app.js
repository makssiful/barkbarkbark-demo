// barkbarkbark SPA (Phase 5) — no-build vanilla JS.
// Security rule: all user-provided text goes through textContent / text nodes,
// never innerHTML. innerHTML is not used anywhere in this file.
'use strict';

const $ = (id) => document.getElementById(id);

const state = {
  user: null,
  socket: null,
  mode: 'groups', // 'groups' | 'dms' (Issue #3) — which sidebar view is active
  servers: [],
  dms: [], // DM list for the sidebar (Issue #3), from GET /api/dms
  presence: {}, // userId -> 'online'|'idle' (Issue #5); offline = absent
  server: null, // currently open server
  channels: [],
  channel: null, // currently open channel (a DM sets channel.dmPeer too)
  messages: [], // ascending by id, for the open channel
  replyTo: null, // message being replied to (Issue #4), cleared on send/switch
  hasMore: false, // older pages available
  loadingOlder: false,
  loadSeq: 0, // guards against stale renders when switching channels fast
};

const PAGE_SIZE = 50;
const FALLBACK_AVATAR = (username) =>
  `https://api.dicebear.com/10.x/fun-emoji/svg?seed=${encodeURIComponent(username)}`;

// ---- helpers ----

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// The mic (Web Speech API) requires a secure context. If someone lands on the
// plain http:// tailnet URL (which shows "Not secure" and offers no mic
// permissions), silently upgrade them to https. Localhost stays http for dev.
if (
  location.protocol === 'http:' &&
  location.hostname !== 'localhost' &&
  location.hostname !== '127.0.0.1'
) {
  location.replace('https://' + location.host + location.pathname + location.search);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Twitch-style per-chatter name color: deterministic hue from the username,
// bright enough to stay readable on the dark theme. Cached per session.
const USER_COLOR_CACHE = new Map();
function userColor(name) {
  const key = String(name || '?');
  let color = USER_COLOR_CACHE.get(key);
  if (!color) {
    let h = 0;
    for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    color = `hsl(${h % 360} 70% 68%)`;
    USER_COLOR_CACHE.set(key, color);
  }
  return color;
}

// Discord-style message timestamp: "Today at 3:45 PM" / "Yesterday at …" / date.
function fmtMsgTime(unixSec) {
  const d = new Date(unixSec * 1000);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Today at ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday at ${time}`;
  return `${d.toLocaleDateString()} ${time}`;
}

function showView(view) {
  $('login-view').classList.toggle('hidden', view !== 'login');
  $('app-view').classList.toggle('hidden', view !== 'app');
}

// ---- login / logout ----

// The same card switches between login, signup, and recovery-code reset modes.
let authMode = 'login'; // 'login' | 'signup' | 'reset'

function setAuthMode(mode) {
  authMode = mode;
  const isSignup = mode === 'signup';
  const isReset = mode === 'reset';
  $('reset-code-label').classList.toggle('hidden', !isReset);
  $('reset-code').required = isReset;
  $('signup-confirm-label').classList.toggle('hidden', !(isSignup || isReset));
  $('signup-confirm').required = isSignup || isReset;
  $('login-password-text').textContent = isReset ? 'new password' : 'password';
  $('login-password').autocomplete = isSignup || isReset ? 'new-password' : 'current-password';
  $('auth-submit').textContent = isSignup
    ? 'create account'
    : isReset
      ? 'reset password'
      : 'log in';
  $('auth-toggle').textContent = mode === 'login' ? 'sign up' : 'log in instead';
  $('auth-forgot').classList.toggle('hidden', mode !== 'login');
  $('login-error').textContent = '';
}

$('auth-toggle').addEventListener('click', () => {
  setAuthMode(authMode === 'login' ? 'signup' : 'login');
});

$('auth-forgot').addEventListener('click', () => {
  setAuthMode('reset');
});

async function copySecretText(text, btn) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.textContent;
    btn.textContent = 'copied!';
    setTimeout(() => {
      btn.textContent = prev;
    }, 1500);
  } catch {
    btn.textContent = 'copy failed';
  }
}

function showRecoveryBanner(message, code = '') {
  $('recovery-banner-text').textContent = message;
  const codeEl = $('recovery-banner-code');
  const copyBtn = $('recovery-banner-copy');
  if (code) {
    codeEl.textContent = code;
    codeEl.classList.remove('hidden');
    copyBtn.classList.remove('hidden');
  } else {
    codeEl.textContent = '';
    codeEl.classList.add('hidden');
    copyBtn.classList.add('hidden');
  }
  $('recovery-banner').classList.remove('hidden');
}

$('recovery-banner-copy').addEventListener('click', () => {
  copySecretText($('recovery-banner-code').textContent, $('recovery-banner-copy'));
});

$('recovery-banner-dismiss').addEventListener('click', () => {
  $('recovery-banner').classList.add('hidden');
  $('recovery-banner-code').textContent = '';
});

async function init() {
  try {
    const { user } = await api('/api/me');
    enterApp(user);
  } catch {
    showView('login');
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  if (authMode === 'signup') {
    const password = $('login-password').value;
    if (password.length < 8) {
      $('login-error').textContent = 'password must be at least 8 characters';
      return;
    }
    if (password !== $('signup-confirm').value) {
      $('login-error').textContent = 'passwords do not match';
      return;
    }
    try {
      const { user, recovery_code } = await api('/api/register', {
        method: 'POST',
        body: { username: $('login-username').value, password },
      });
      $('login-form').reset();
      setAuthMode('login');
      enterApp(user); // auto-login: server already set the session cookie
      if (recovery_code) {
        showRecoveryBanner('Save your one-time recovery code (shown once):', recovery_code);
      }
    } catch (err) {
      $('login-error').textContent =
        err.status === 400 ? err.message : 'signup failed, try again';
    }
    return;
  }
  if (authMode === 'reset') {
    const newPassword = $('login-password').value;
    if (newPassword.length < 8) {
      $('login-error').textContent = 'new password must be at least 8 characters';
      return;
    }
    if (newPassword !== $('signup-confirm').value) {
      $('login-error').textContent = 'passwords do not match';
      return;
    }
    try {
      const { user } = await api('/api/reset-password', {
        method: 'POST',
        body: {
          username: $('login-username').value,
          recovery_code: $('reset-code').value,
          new_password: newPassword,
        },
      });
      $('login-form').reset();
      setAuthMode('login');
      enterApp(user);
      showRecoveryBanner(
        'Password reset! Your old recovery code was used — generate a new one in Settings (⚙).'
      );
    } catch (err) {
      $('login-error').textContent =
        err.status === 401 ? 'invalid username or recovery code' : err.message;
    }
    return;
  }
  try {
    const { user } = await api('/api/login', {
      method: 'POST',
      body: { username: $('login-username').value, password: $('login-password').value },
    });
    $('login-form').reset();
    enterApp(user);
  } catch (err) {
    $('login-error').textContent =
      err.status === 401 ? 'invalid username or password' : err.message;
  }
});

$('logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  if (state.socket) state.socket.disconnect();
  location.reload();
});

// ---- app bootstrap ----

function enterApp(user) {
  state.user = user;
  const meAvatar = $('me-avatar');
  meAvatar.src = user.avatar_url || FALLBACK_AVATAR(user.username);
  meAvatar.classList.remove('hidden');
  showView('app');
  connectSocket();
  loadServers();
  loadDms();
}

function connectSocket() {
  state.socket = io(); // same-origin; session cookie flows automatically
  state.socket.on('connect', () => {
    // Socket.IO auto-reconnects with an empty room set — re-join the channel
    // the user is viewing and re-fetch it (messages sent while offline were
    // missed). Without this, realtime silently dies after a network blip (P2).
    if (state.channel) {
      state.socket.emit('join', state.channel.id);
      refreshChannel();
    }
  });
  state.socket.on('message:new', onMessageNew);
  state.socket.on('message:update', onMessageUpdate);
  state.socket.on('dictate:update', onDictateUpdate);
  // Presence + typing (Issue #5): snapshot on connect, then deltas.
  state.socket.on('presence:state', (snapshot) => {
    state.presence = snapshot || {};
    refreshPresenceUI();
  });
  state.socket.on('presence:update', (d) => {
    if (!d?.user_id) return;
    if (d.status === 'offline') delete state.presence[d.user_id];
    else state.presence[d.user_id] = d.status;
    refreshPresenceUI();
  });
  state.socket.on('typing:update', onTypingUpdate);
  state.socket.on('avatar:update', (d) => {
    if (d?.user_id && d?.avatar_url) refreshUserAvatars(d.user_id, d.avatar_url);
  });
  state.socket.on('connect_error', (err) => console.warn('socket:', err.message));
}

// ---- servers ----

async function loadServers() {
  state.servers = await api('/api/servers');
  renderServers();
}

function renderServers() {
  const list = $('server-list');
  list.textContent = '';
  if (state.servers.length === 0) {
    list.appendChild(
      el(
        'p',
        'empty-hint',
        'No group chats yet. Press + to start one, or ask a friend to invite you.'
      )
    );
  }
  for (const server of state.servers) {
    const btn = el('button', 'server-btn', server.name.slice(0, 2).toUpperCase());
    btn.type = 'button';
    btn.title = server.name;
    btn.classList.toggle('active', state.server?.id === server.id);
    btn.addEventListener('click', () => selectServer(server));
    list.appendChild(btn);
  }
}

// '＋ new group chat' opens a modal with a full-width name input (the inline
// form in the narrow rail wrapped text — see the modal in index.html).
function openNewServerModal() {
  $('new-server-modal').classList.remove('hidden');
  $('server-name').focus();
}

function closeNewServerModal() {
  $('new-server-modal').classList.add('hidden');
  $('server-form').reset();
  $('server-notice').textContent = '';
  $('server-notice').className = 'notice';
}

$('new-server-btn').addEventListener('click', openNewServerModal);
$('modal-cancel').addEventListener('click', closeNewServerModal);
// backdrop click (target === the overlay itself) closes too
$('new-server-modal').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeNewServerModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('new-server-modal').classList.contains('hidden')) {
    closeNewServerModal();
  }
});

$('server-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('server-name').value.trim();
  if (!name) return;
  try {
    const server = await api('/api/servers', { method: 'POST', body: { name } });
    closeNewServerModal();
    state.servers.push(server);
    renderServers();
    selectServer(server);
  } catch (err) {
    $('server-notice').textContent = err.message;
    $('server-notice').className = 'notice err';
  }
});

// Delete the whole group chat (owner only). Confirm first — everything in it
// (channels, messages, memberships) is destroyed.
// ---- group control panel ----
// One panel per group chat, opened by the header button (gear + your display
// name). Contents: display name (everyone), invite (everyone — any member may
// invite), delete (owner only, or an admin — red danger section).

function closeGroupControl() {
  $('group-control-panel').classList.add('hidden');
}

function updateGroupControlName() {
  // The button label shows how YOU appear in this group: display name if set,
  // else username.
  $('group-control-name').textContent =
    state.server?.display_name || state.user?.username || '';
}

$('group-control-btn').addEventListener('click', () => {
  const panel = $('group-control-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) {
    $('gc-title').textContent = state.server?.name ?? 'group control';
    $('nickname-input').value = state.server?.display_name ?? '';
    $('nickname-input').focus();
    $('nickname-notice').textContent = '';
    $('invite-notice').textContent = '';
    $('group-delete-notice').textContent = '';
    $('group-delete-notice').className = 'notice';
  }
});

$('group-control-close').addEventListener('click', closeGroupControl);

// Delete the whole group chat — owner or admin only (the danger section hides
// for plain members, and the server rejects non-owners/admins regardless).
// Confirm first: everything in it (channels, messages, memberships) is gone.
$('group-delete-btn').addEventListener('click', async () => {
  const server = state.server;
  if (!server) return;
  if (!window.confirm(`Delete "${server.name}" and ALL its messages? This cannot be undone.`)) {
    return;
  }
  try {
    await api(`/api/servers/${server.id}`, { method: 'DELETE' });
    if (state.channel) state.socket.emit('leave', state.channel.id);
    state.server = null;
    state.channel = null;
    state.messages = [];
    state.servers = state.servers.filter((s) => s.id !== server.id);
    closeGroupControl();
    renderServers();
    renderChatShell();
    $('messages').textContent = '';
    $('channel-list').textContent = '';
    $('server-title').textContent = '';
  } catch (err) {
    $('group-delete-notice').textContent = err.message;
    $('group-delete-notice').className = 'notice err';
  }
});

async function selectServer(server) {
  // Leave the previous channel's room first — selectChannel only leaves when
  // state.channel is truthy, and it is nulled below (stale room leak, P3).
  if (state.channel) state.socket.emit('leave', state.channel.id);
  state.server = server;
  state.channel = null;
  state.messages = [];
  renderServers();
  $('server-title').textContent = server.name;
  $('channel-form').classList.remove('hidden');
  // The control button always shows (display name label); the danger zone
  // (delete) is for the owner or admins only. Reset on every switch.
  updateGroupControlName();
  $('gc-danger').classList.toggle('hidden', !(server.owner_id === state.user?.id || state.user?.is_admin));
  closeGroupControl();
  $('nickname-form').reset();
  $('nickname-notice').textContent = '';
  $('invite-form').reset();
  $('invite-notice').textContent = '';
  $('channel-notice').textContent = '';
  $('channel-notice').className = 'notice';
  renderChatShell();
  state.channels = await api(`/api/servers/${server.id}/channels`);
  renderChannels();
  if (state.channels.length > 0) selectChannel(state.channels[0]);
}

// ---- channels ----

function renderChannels() {
  const list = $('channel-list');
  list.textContent = '';
  if (state.channels.length === 0) {
    list.appendChild(
      el('p', 'empty-hint', 'No chats in this group yet. Type a name below and press +.')
    );
  }
  for (const channel of state.channels) {
    const btn = el('button', 'channel-btn', `# ${channel.name}`);
    btn.type = 'button';
    btn.classList.toggle('active', state.channel?.id === channel.id);
    btn.addEventListener('click', () => selectChannel(channel));
    list.appendChild(btn);
  }
}

$('channel-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('channel-name').value.trim();
  if (!name || !state.server) return;
  try {
    const channel = await api(`/api/servers/${state.server.id}/channels`, {
      method: 'POST',
      body: { name },
    });
    $('channel-form').reset();
    $('channel-notice').textContent = '';
    $('channel-notice').className = 'notice';
    state.channels.push(channel);
    renderChannels();
    selectChannel(channel);
  } catch (err) {
    $('channel-notice').textContent = err.message;
    $('channel-notice').className = 'notice err';
  }
});

// ---- 1:1 DMs (Issue #3) ----
// Mode switch: the rail tabs rebind #channels-col between group channels and
// the DM list. A DM opens its single channel through the same pipeline
// (join room, messages, composer, dictation) — only the chrome differs.

function setMode(mode) {
  state.mode = mode;
  const groups = mode === 'groups';
  $('mode-groups').classList.toggle('active', groups);
  $('mode-dms').classList.toggle('active', !groups);
  $('new-server-btn').classList.toggle('hidden', !groups);
  $('server-list').classList.toggle('hidden', !groups);
  $('dm-form').classList.toggle('hidden', groups);
  $('group-control-btn').classList.toggle('hidden', !groups);
  $('dm-notice').textContent = '';
  $('channel-notice').textContent = '';
  $('channel-notice').className = 'notice';
  closeGroupControl();
  // Whatever is open belongs to the other mode's list — close it cleanly.
  if (state.channel) state.socket.emit('leave', state.channel.id);
  state.channel = null;
  state.messages = [];
  state.hasMore = false;
  renderChatShell();
  if (groups) {
    $('server-title').textContent = state.server?.name ?? '';
    if (state.server) {
      updateGroupControlName();
      $('channel-form').classList.remove('hidden');
      renderChannels();
      if (state.channels.length > 0) selectChannel(state.channels[0]);
    } else {
      $('channel-list').textContent = '';
    }
  } else {
    $('server-title').textContent = 'direct messages';
    $('channel-form').classList.add('hidden');
    renderDms();
  }
}

$('mode-groups').addEventListener('click', () => setMode('groups'));
$('mode-dms').addEventListener('click', () => setMode('dms'));

async function loadDms() {
  try {
    state.dms = await api('/api/dms');
  } catch (err) {
    console.warn('load dms:', err.message);
  }
}

function renderDms() {
  const list = $('channel-list');
  list.textContent = '';
  if (state.dms.length === 0) {
    list.appendChild(
      el(
        'p',
        'empty-hint',
        'Type a friend’s username below. They need an account first.'
      )
    );
  }
  for (const dm of state.dms) {
    const btn = el('button', 'channel-btn dm-btn');
    btn.type = 'button';
    btn.classList.toggle('active', state.channel?.id === dm.channel_id);
    const nameEl = el('span', 'dm-name', `@ ${dm.peer_username}`);
    const status = state.presence[dm.peer_id]; // Issue #5: online/idle dot
    if (status) nameEl.prepend(el('span', `presence-dot ${status}`));
    btn.appendChild(nameEl);
    if (dm.last_body) {
      const snippet = `${dm.last_username}: ${dm.last_body}`;
      btn.appendChild(
        el('span', 'dm-last', snippet.length > 60 ? snippet.slice(0, 60) + '…' : snippet)
      );
    }
    btn.addEventListener('click', () => selectDm(dm));
    list.appendChild(btn);
  }
}

async function selectDm(dm) {
  if (state.channel?.id === dm.channel_id) return;
  stopDictationForChannelSwitch(); // same rule as channels: never carry dictation across
  if (state.channel) state.socket.emit('leave', state.channel.id);
  state.channel = {
    id: dm.channel_id,
    name: dm.peer_username,
    dmPeer: { username: dm.peer_username, avatar_url: dm.peer_avatar_url },
  };
  state.messages = [];
  state.hasMore = false;
  state.socket.emit('join', dm.channel_id);
  renderDms();
  renderChatShell();
  await refreshChannel();
}

$('dm-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('dm-username').value.trim();
  if (!username) return;
  const notice = $('dm-notice');
  notice.textContent = '';
  try {
    const dm = await api('/api/dms', { method: 'POST', body: { username } });
    $('dm-form').reset();
    await loadDms();
    renderDms();
    // openDm is server-side idempotent — the entry exists in the fresh list.
    const entry = state.dms.find((d) => d.channel_id === dm.channel_id);
    if (entry) selectDm(entry);
  } catch (err) {
    notice.textContent =
      err.status === 404
        ? `no account '${username}' — they need to sign up first`
        : err.status === 400
          ? err.message
          : 'could not open dm';
    notice.className = 'notice err';
  }
});

// ---- invite members (any member of the group) ----
// All status text goes through textContent; username is read from input.value
// and never touches innerHTML.

let inviteNoticeTimer = null;

function inviteNotice(text, ok) {
  const notice = $('invite-notice');
  notice.textContent = text;
  notice.className = ok ? 'notice ok' : 'notice err';
  clearTimeout(inviteNoticeTimer);
  if (ok) {
    inviteNoticeTimer = setTimeout(() => {
      notice.textContent = '';
    }, 3000);
  }
}

$('invite-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('invite-username').value.trim();
  if (!username || !state.server) return;
  try {
    await api(`/api/servers/${state.server.id}/members`, {
      method: 'POST',
      body: { username },
    });
    $('invite-form').reset();
    inviteNotice(`invited ${username}`, true);
  } catch (err) {
    // Echo the username so the failure is unambiguous: "already in group" and
    // "no account yet" are the two confusing cases for new users.
    inviteNotice(
      err.status === 404
        ? `no account '${username}' — they need to sign up first`
        : err.status === 400
          ? `${username} is already in this group`
          : err.status === 403
            ? 'you are not a member of this server'
            : 'invite failed',
      false
    );
  }
});

// ---- per-server display name (nickname) ----
// The current value rides on state.server (from /api/servers); saving PATCHes
// the membership row and updates that same object in state.servers. The
// control button label (gear + name) refreshes to match.

$('nickname-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.server) return;
  const notice = $('nickname-notice');
  try {
    const { display_name } = await api(`/api/servers/${state.server.id}/members/me`, {
      method: 'PATCH',
      body: { display_name: $('nickname-input').value },
    });
    // state.server is the same object as its entry in state.servers.
    state.server.display_name = display_name;
    updateGroupControlName();
    notice.textContent = 'saved';
    notice.className = 'notice ok';
  } catch (err) {
    notice.textContent = err.message;
    notice.className = 'notice err';
  }
});

async function selectChannel(channel) {
  if (state.channel?.id === channel.id) return;
  stopDictationForChannelSwitch(); // Issue #6: never carry a live dictation into another channel
  if (state.channel) state.socket.emit('leave', state.channel.id);
  state.channel = channel;
  state.messages = [];
  state.hasMore = false;
  state.socket.emit('join', channel.id);
  renderChannels();
  renderChatShell();
  await refreshChannel();
}

// Loads the newest page for the active channel. Also used after socket
// reconnects to catch messages missed while offline.
async function refreshChannel() {
  const channelId = state.channel?.id;
  if (!channelId) return;
  const seq = ++state.loadSeq;
  const messages = await api(`/api/channels/${channelId}/messages?limit=${PAGE_SIZE}`);
  if (seq !== state.loadSeq || state.channel?.id !== channelId) return; // user moved on
  state.messages = messages;
  state.hasMore = messages.length === PAGE_SIZE;
  renderMessages();
  scrollToBottom();
}

// ---- messages ----

function renderChatShell() {
  $('chat-title').textContent = state.channel
    ? state.channel.dmPeer
      ? `@ ${state.channel.name}`
      : `# ${state.channel.name}`
    : '';
  $('messages').textContent = '';
  $('composer').classList.toggle('hidden', !state.channel);
  $('pins-btn').classList.toggle('hidden', !state.channel);
  $('pins-panel').classList.add('hidden');
  clearReplyTo();
  clearTypers();
  // Phase 6: never leave the popovers floating over an empty chat pane.
  $('emoji-picker').classList.add('hidden');
  $('gif-panel').classList.add('hidden');
  $('settings-panel').classList.add('hidden');
  $('settings-notice').textContent = '';
}

function renderMessages() {
  const box = $('messages');
  box.textContent = '';
  if (state.messages.length === 0) {
    box.appendChild(el('p', 'empty-hint', 'No messages yet. Say hello in the box below.'));
    return;
  }
  for (const message of state.messages) box.appendChild(messageNode(message));
}

function appendMessageNode(message) {
  $('messages').querySelector('.empty-hint')?.remove();
  $('messages').appendChild(messageNode(message));
}

function messageNode(message) {
  const node = el('article', 'msg');
  node.dataset.messageId = message.id;

  const avatar = el('img', 'avatar');
  avatar.src = message.user.avatar_url || FALLBACK_AVATAR(message.user.username);
  avatar.alt = '';
  avatar.dataset.userId = message.user.id; // for live avatar refresh
  avatar.onerror = () => {
    avatar.onerror = null;
    avatar.src = FALLBACK_AVATAR(message.user.username);
  };

  const main = el('div', 'msg-main');

  // Issue #4: reply quote strip above the header (no nested threads — one level).
  if (message.reply_to) {
    const quote = el('div', 'msg-reply');
    quote.textContent = message.reply_to.deleted
      ? '↩ original message deleted'
      : `↩ @${message.reply_to.username ?? '?'}: ${message.reply_to.snippet}`;
    main.appendChild(quote);
  }

  const header = el('header', 'msg-header');
  const userEl = el('span', 'msg-user', message.user.display_name || message.user.username);
  userEl.style.color = userColor(message.user.username); // per-chatter color
  header.appendChild(userEl);
  header.appendChild(el('time', 'msg-time', fmtMsgTime(message.created_at)));
  if (message.edited_at && !message.deleted_at) {
    header.appendChild(el('span', 'msg-edited', '(edited)'));
  }
  if (message.pinned_at && !message.deleted_at) {
    header.appendChild(el('span', 'msg-pin-badge', '📌'));
  }
  main.appendChild(header);

  if (message.deleted_at) {
    // Soft-delete tombstone: row stays so replies keep their context.
    main.appendChild(el('div', 'msg-body msg-deleted', 'message deleted'));
  } else {
    main.appendChild(el('div', 'msg-body', message.body)); // textContent — XSS-safe
    // Phase 5: link-preview card under the body, when the unfurl produced one.
    const card = previewCard(parsePreview(message));
    if (card) main.appendChild(card);
  }

  node.appendChild(avatar);
  node.appendChild(main);
  if (!message.deleted_at) node.appendChild(msgActions(message, node));
  return node;
}

// ---- message actions: reply / edit / pin / delete (Issue #4) ----
// Hover bar per message. Permissions mirror the server: reply + pin for all
// members, edit for the author, delete for the author or an admin.

function msgActions(message, node) {
  const bar = el('div', 'msg-actions');
  const add = (label, title, fn) => {
    const btn = el('button', '', label);
    btn.type = 'button';
    btn.title = title;
    btn.addEventListener('click', fn);
    bar.appendChild(btn);
  };
  add('↩', 'reply', () => setReplyTo(message));
  if (message.user.id === state.user?.id) {
    add('✎', 'edit', () => startEdit(message, node));
  }
  const pinned = message.pinned_at != null;
  add('📌', pinned ? 'unpin' : 'pin', () => togglePin(message, pinned));
  if (message.user.id === state.user?.id || state.user?.is_admin) {
    add('🗑', 'delete', () => deleteMessage(message));
  }
  return bar;
}

function setReplyTo(message) {
  state.replyTo = message;
  const name = message.user.display_name || message.user.username;
  $('reply-bar-text').textContent = `replying to @${name}: ${message.body.slice(0, 80)}`;
  $('reply-bar').classList.remove('hidden');
  $('composer-input').focus();
}

function clearReplyTo() {
  state.replyTo = null;
  $('reply-bar').classList.add('hidden');
}

$('reply-cancel').addEventListener('click', clearReplyTo);

// Inline edit: swap the body for an input; Enter saves, Esc/blur cancels.
// A successful PATCH echoes back as message:update, which re-renders the row.
function startEdit(message, node) {
  const bodyEl = node.querySelector('.msg-body');
  if (!bodyEl || node.querySelector('.msg-edit-input')) return;
  const input = el('input', 'msg-edit-input');
  input.value = message.body;
  input.maxLength = 4000;
  bodyEl.replaceWith(input);
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  const cancel = () => {
    if (input.isConnected) input.replaceWith(el('div', 'msg-body', message.body));
  };
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') {
      cancel();
      return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const body = input.value.trim();
    if (!body || body === message.body) {
      cancel();
      return;
    }
    try {
      await api(`/api/messages/${message.id}`, { method: 'PATCH', body: { body } });
    } catch (err) {
      console.warn('edit:', err.message);
      cancel();
    }
  });
  input.addEventListener('blur', cancel);
}

// ↑ in an empty composer edits your most recent message (Discord muscle memory).
function editLastOwnMessage() {
  const mine = [...state.messages]
    .reverse()
    .find((m) => m.user.id === state.user?.id && !m.deleted_at);
  if (!mine) return;
  const node = document.querySelector(`article.msg[data-message-id="${mine.id}"]`);
  if (node) startEdit(mine, node);
}

$('composer-input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.replyTo) {
    clearReplyTo();
    e.stopPropagation();
    return;
  }
  if (e.key === 'ArrowUp' && !e.target.value) {
    e.preventDefault();
    editLastOwnMessage();
  }
});

async function togglePin(message, pinned) {
  try {
    if (pinned) {
      await api(`/api/channels/${message.channel_id}/pins/${message.id}`, { method: 'DELETE' });
    } else {
      await api(`/api/channels/${message.channel_id}/pins`, {
        method: 'POST',
        body: { message_id: message.id },
      });
    }
    // The message:update broadcast re-renders the row (📌 badge).
  } catch (err) {
    console.warn('pin:', err.message);
  }
}

async function deleteMessage(message) {
  if (!window.confirm('Delete this message?')) return;
  try {
    await api(`/api/messages/${message.id}`, { method: 'DELETE' });
  } catch (err) {
    console.warn('delete:', err.message);
  }
}

// ---- pins panel (Issue #4) ----

$('pins-btn').addEventListener('click', async () => {
  const panel = $('pins-panel');
  panel.classList.toggle('hidden');
  if (panel.classList.contains('hidden') || !state.channel) return;
  const list = $('pins-list');
  list.textContent = '…';
  try {
    const pins = await api(`/api/channels/${state.channel.id}/pins`);
    list.textContent = '';
    if (pins.length === 0) {
      list.appendChild(el('p', 'pins-empty', 'nothing pinned yet'));
      return;
    }
    for (const m of pins) {
      const item = el('button', 'pin-item');
      item.type = 'button';
      const nameEl = el('span', 'pin-user', m.user.display_name || m.user.username);
      nameEl.style.color = userColor(m.user.username);
      item.appendChild(nameEl);
      item.appendChild(el('span', 'pin-body', m.body.slice(0, 100)));
      item.addEventListener('click', () => {
        const node = document.querySelector(`article.msg[data-message-id="${m.id}"]`);
        if (node) {
          node.scrollIntoView({ block: 'center' });
          node.classList.add('msg-flash');
          setTimeout(() => node.classList.remove('msg-flash'), 1200);
        }
        panel.classList.add('hidden');
      });
      list.appendChild(item);
    }
  } catch {
    list.textContent = 'could not load pins';
  }
});

// ---- presence + typing indicators (Issue #5) ----

function refreshPresenceUI() {
  // Presence shows as dots on the DM list (the only surface today).
  if (state.mode === 'dms') renderDms();
}

// Who is typing in the open channel; every entry self-expires (the server
// sends ticks, not stop events, so silence means "stopped").
const typers = new Map(); // userId -> { name, timer }
const TYPER_TTL_MS = 4_000;

function onTypingUpdate(d) {
  if (!state.channel || d.channel_id !== state.channel.id) return;
  if (!d.user?.id || d.user.id === state.user?.id) return;
  clearTimeout(typers.get(d.user.id)?.timer);
  typers.set(d.user.id, {
    name: d.user.display_name || d.user.username || 'someone',
    timer: setTimeout(() => {
      typers.delete(d.user.id);
      renderTypingLine();
    }, TYPER_TTL_MS),
  });
  renderTypingLine();
}

function renderTypingLine() {
  const names = [...typers.values()].map((t) => t.name);
  const line = $('typing-line');
  if (names.length === 0) {
    line.textContent = '';
    return;
  }
  line.textContent =
    names.length === 1
      ? `${names[0]} is typing…`
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are typing…`;
}

function clearTypers() {
  for (const t of typers.values()) clearTimeout(t.timer);
  typers.clear();
  renderTypingLine();
}

// Outgoing ticks: at most one per 2s (the server throttles too).
let typingLastSent = 0;
$('composer-input').addEventListener('input', () => {
  if (!state.channel || !state.socket) return;
  if (!$('composer-input').value.trim()) return;
  const now = Date.now();
  if (now - typingLastSent < 2000) return;
  typingLastSent = now;
  state.socket.emit('typing', state.channel.id);
});

// ---- link preview cards (Phase 5) ----
// preview_json is server-fetched JSON, but it is rendered exactly like user
// text: textContent + href/src property assignment only, never innerHTML.

function parsePreview(message) {
  if (!message.preview_json) return null;
  try {
    return JSON.parse(message.preview_json);
  } catch {
    return null;
  }
}

// Only http(s) may end up in href/src — anything else would break the XSS
// invariant (e.g. a javascript: URL smuggled into a preview field).
function httpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

// Builds the card, or null when the preview is not renderable.
function previewCard(preview) {
  if (!preview) return null;

  // 'gif' cards arrive from Phase 6 ({ type: 'gif', giphyId, fullUrl });
  // handled generally here so that phase only needs to emit the JSON.
  if (preview.type === 'gif') {
    const fullUrl = httpUrl(preview.fullUrl);
    if (!fullUrl) return null;
    const card = el('div', 'preview-card');
    const img = el('img', 'preview-gif');
    img.src = fullUrl;
    img.alt = 'GIF';
    img.onerror = () => img.classList.add('hidden');
    card.appendChild(img);
    return card;
  }

  const mediaType = preview.mediaType;
  if (mediaType !== 'html' && mediaType !== 'image' && mediaType !== 'video') return null;
  const url = httpUrl(preview.url);
  if (!url) return null;

  const card = el('div', 'preview-card');

  if (httpUrl(preview.image)) {
    // mediaType 'image' shows the image itself large; html/video get a thumb.
    const thumb = el(
      'img',
      mediaType === 'image' ? 'preview-thumb preview-thumb-full' : 'preview-thumb'
    );
    thumb.src = preview.image;
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.onerror = () => thumb.classList.add('hidden'); // broken image: hide it
    card.appendChild(thumb);
  }

  if (mediaType === 'video') {
    // No autoplay / no embed: thumbnail + a plain link out.
    const watch = el('a', 'preview-watch', `watch on ${preview.siteName || 'source'}`);
    watch.href = url;
    watch.target = '_blank';
    watch.rel = 'noopener';
    card.appendChild(watch);
    return card;
  }

  const info = el('div', 'preview-info');
  if (preview.siteName) info.appendChild(el('div', 'preview-site', preview.siteName));
  const title = el('a', 'preview-title', preview.title || url);
  title.href = url;
  title.target = '_blank';
  title.rel = 'noopener';
  info.appendChild(title);
  if (preview.description) info.appendChild(el('div', 'preview-desc', preview.description));
  card.appendChild(info);
  return card;
}

function nearBottom() {
  const box = $('messages');
  return box.scrollHeight - box.scrollTop - box.clientHeight < 80;
}

function scrollToBottom() {
  const box = $('messages');
  box.scrollTop = box.scrollHeight;
}

function onMessageNew(message) {
  if (!state.channel || message.channel_id !== state.channel.id) {
    // Not the open channel: if it's one of our DMs, refresh the sidebar
    // snippet so the list shows the latest line (Issue #3).
    const dm = state.dms.find((d) => d.channel_id === message.channel_id);
    if (dm) {
      dm.last_body = message.body;
      dm.last_username = message.user?.username ?? '';
      if (state.mode === 'dms') renderDms();
    }
    return;
  }
  if (state.messages.some((m) => m.id === message.id)) return; // own POST already rendered
  const stick = nearBottom();
  state.messages.push(message);
  appendMessageNode(message);
  appendPipLog(message); // live chat log inside the PiP window
  if (stick) scrollToBottom();
}

// Phase 5: the unfurled preview arrives after message:new. Replace the whole
// row so the card appears; ignore updates for rows we never rendered.
function onMessageUpdate(message) {
  if (!state.channel || message.channel_id !== state.channel.id) return;
  const index = state.messages.findIndex((m) => m.id === message.id);
  if (index === -1) return; // not on the loaded pages
  state.messages[index] = message;
  const node = document.querySelector(`article.msg[data-message-id="${message.id}"]`);
  if (!node) return;
  node.replaceWith(messageNode(message));
}

// Infinite scroll up: at the top, load the older page before the first visible id.
$('messages').addEventListener('scroll', async () => {
  const box = $('messages');
  if (box.scrollTop > 40 || state.loadingOlder || !state.hasMore || !state.channel) return;
  const first = state.messages[0];
  if (!first) return;
  state.loadingOlder = true;
  try {
    const older = await api(
      `/api/channels/${state.channel.id}/messages?before=${first.id}&limit=${PAGE_SIZE}`
    );
    if (state.messages[0]?.id !== first.id) return; // channel changed mid-flight
    state.hasMore = older.length === PAGE_SIZE;
    if (older.length === 0) return;
    state.messages = older.concat(state.messages);
    // Prepend and keep the viewport anchored where the user was reading.
    const prevHeight = box.scrollHeight;
    const fragment = document.createDocumentFragment();
    for (const message of older) fragment.appendChild(messageNode(message));
    box.prepend(fragment);
    box.scrollTop = box.scrollHeight - prevHeight;
  } finally {
    state.loadingOlder = false;
  }
});

// ---- composer ----

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('composer-input');
  const body = input.value.trim();
  if (!body || !state.channel) return;
  try {
    const message = await api(`/api/channels/${state.channel.id}/messages`, {
      method: 'POST',
      body: { body, reply_to_id: state.replyTo?.id ?? null },
    });
    input.value = '';
    clearReplyTo();
    // Server also broadcasts message:new; render our own copy immediately and
    // let onMessageNew's id check drop the duplicate echo.
    if (!state.messages.some((m) => m.id === message.id)) {
      state.messages.push(message);
      appendMessageNode(message);
    }
    scrollToBottom();
  } catch (err) {
    console.warn('send:', err.message);
  }
});

// ---- composer add-ons: emoji + GIF (Phase 6) ----

const emojiPicker = $('emoji-picker');

$('emoji-btn').addEventListener('click', () => {
  $('gif-panel').classList.add('hidden');
  emojiPicker.classList.toggle('hidden');
});

// Clicking the picker moves focus into its shadow DOM, but text inputs keep
// their selection after blur — so setRangeText lands at the last cursor
// position, or appends when the input was never focused.
emojiPicker.addEventListener('emoji-click', (event) => {
  const input = $('composer-input');
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.setRangeText(event.detail.unicode, start, end, 'end');
  input.focus();
});

$('gif-btn').addEventListener('click', () => {
  emojiPicker.classList.add('hidden');
  const panel = $('gif-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) $('gif-search-input').focus();
});

$('gif-search-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('gif-search-input').value.trim();
  if (!q || !state.channel) return;
  const status = $('gif-status');
  const grid = $('gif-grid');
  status.textContent = 'searching…';
  grid.textContent = '';
  try {
    const { results } = await api(`/api/gif/search?q=${encodeURIComponent(q)}`);
    status.textContent = results.length === 0 ? 'no results' : '';
    for (const gif of results) {
      // Thumbnails load straight from the Giphy CDN in the browser (ToS) —
      // the server only ever sees the search JSON, never media bytes.
      const btn = el('button', 'gif-thumb');
      btn.type = 'button';
      const img = el('img');
      img.src = gif.previewUrl;
      img.alt = 'GIF';
      img.loading = 'lazy';
      btn.appendChild(img);
      btn.addEventListener('click', () => sendGif(gif));
      grid.appendChild(btn);
    }
  } catch (err) {
    status.textContent =
      err.status === 503 ? 'GIF search is not configured' : 'GIF search failed';
  }
});

// body stays the raw Giphy URL (visible as message text); preview_json drives
// the gif branch of previewCard() (Phase 5) on every client.
async function sendGif(gif) {
  if (!state.channel) return;
  $('gif-panel').classList.add('hidden');
  try {
    const message = await api(`/api/channels/${state.channel.id}/messages`, {
      method: 'POST',
      body: {
        body: gif.fullUrl,
        preview_json: { type: 'gif', giphyId: gif.id, fullUrl: gif.fullUrl },
      },
    });
    if (!state.messages.some((m) => m.id === message.id)) {
      state.messages.push(message);
      appendMessageNode(message);
    }
    scrollToBottom();
  } catch (err) {
    console.warn('send gif:', err.message);
  }
}

// ---- avatar upload (Phase 7) ----
// The header avatar doubles as the upload trigger; the file input stays
// hidden. img.src assignment only — the XSS invariant holds.

$('me-avatar').addEventListener('click', () => $('avatar-input').click());

$('avatar-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = ''; // allow re-picking the same file
  if (!file) return;
  const form = new FormData();
  form.append('avatar', file);
  try {
    const res = await fetch('/api/me/avatar', { method: 'POST', body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `upload failed (${res.status})`);
    state.user = data.user;
    refreshUserAvatars(state.user.id, data.user.avatar_url); // header + all rendered message avatars
  } catch (err) {
    console.warn('avatar:', err.message);
  }
});

// Live avatar refresh: update every rendered avatar of a user (message headers)
// and the header chip if it's me. Cache-busted so the same URL re-fetches.
function refreshUserAvatars(userId, avatarUrl) {
  const url = avatarUrl
    ? `${avatarUrl}${avatarUrl.includes('?') ? '&' : '?'}t=${Date.now()}`
    : FALLBACK_AVATAR(state.user?.username ?? '');
  for (const img of document.querySelectorAll(`img.avatar[data-user-id="${userId}"]`)) {
    img.src = url;
  }
  if (state.user?.id === userId) {
    state.user.avatar_url = avatarUrl;
    $('me-avatar').src = url;
  }
}

// ---- settings: change password ----
// Status text via textContent only; api() throws Error with .status set and
// .message taken from the server's { error } body.

function updateRecoveryStatusUI() {
  const has = !!state.user?.has_recovery_code;
  $('recovery-status').textContent = has
    ? 'Status: active (rotating replaces the previous code).'
    : 'Status: not set — generate one in case you forget your password.';
  $('recovery-gen-btn').textContent = has ? 'rotate recovery code' : 'generate recovery code';
}

async function loadAdminUsers() {
  const wrap = $('admin-reset-wrap');
  if (!state.user?.is_admin) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  try {
    const { users } = await api('/api/admin/users');
    const select = $('admin-user-select');
    select.textContent = '';
    for (const u of users) {
      const opt = document.createElement('option');
      opt.value = String(u.id);
      opt.textContent = u.is_admin ? `${u.username} (admin)` : u.username;
      select.appendChild(opt);
    }
  } catch (err) {
    $('admin-reset-notice').textContent = err.message;
    $('admin-reset-notice').className = 'notice err';
  }
}

function closeSettingsPanel() {
  $('settings-panel').classList.add('hidden');
  $('settings-notice').textContent = '';
  $('recovery-notice').textContent = '';
  $('recovery-output').classList.add('hidden');
  $('recovery-code-value').textContent = '';
  $('recovery-form').reset();
  $('admin-reset-notice').textContent = '';
  $('admin-reset-output').classList.add('hidden');
  $('admin-temp-value').textContent = '';
  $('admin-reset-form').reset();
}

$('settings-btn').addEventListener('click', () => {
  const panel = $('settings-panel');
  const opening = panel.classList.contains('hidden');
  if (!opening) {
    closeSettingsPanel();
    return;
  }
  panel.classList.remove('hidden');
  $('settings-notice').textContent = '';
  // Mic Setup first — device list + server STT health for the status strip.
  refreshMicDevices().catch(() => {});
  refreshSttServerStatus().catch(() => {});
  updateMicStatusStrip();
  updateRecoveryStatusUI();
  loadAdminUsers().catch(() => {});
  $('settings-current').focus();
});

$('settings-close').addEventListener('click', closeSettingsPanel);

// ---- themes ----
// Palette lives entirely in style.css :root + [data-theme='…'] blocks; JS only
// flips <html data-theme> and persists the choice. 'dark' (After Dark) is the
// default and matches :root, so no data-theme attribute means dark.
const THEME_KEY = 'barkTheme';
const THEMES = ['dark', 'light', 'oled', 'blurple'];
const themeSelect = $('settings-theme');
const themeToggle = $('theme-toggle');

function applyTheme(name, { persist = true } = {}) {
  const theme = THEMES.includes(name) ? name : 'dark';
  if (theme === 'dark') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  if (persist) localStorage.setItem(THEME_KEY, theme);
  themeSelect.value = theme;
  // ☀ on light (tap to go dark), ☾ on any dark variant (tap to go light).
  themeToggle.textContent = theme === 'light' ? '☀' : '☾';
}

themeSelect.addEventListener('change', () => applyTheme(themeSelect.value));
// Quick toggle: light ↔ last-used dark variant (default After Dark).
themeToggle.addEventListener('click', () => {
  const current = localStorage.getItem(THEME_KEY) || 'dark';
  if (current === 'light') {
    applyTheme(localStorage.getItem(THEME_KEY + ':lastDark') || 'dark');
  } else {
    localStorage.setItem(THEME_KEY + ':lastDark', current);
    applyTheme('light');
  }
});
applyTheme(localStorage.getItem(THEME_KEY) || 'dark', { persist: false });

$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const notice = $('settings-notice');
  try {
    await api('/api/me/password', {
      method: 'POST',
      body: {
        current_password: $('settings-current').value,
        new_password: $('settings-new').value,
      },
    });
    $('settings-form').reset();
    notice.textContent = 'password changed';
    notice.className = 'notice ok';
  } catch (err) {
    notice.textContent = err.status === 401 ? 'current password incorrect' : err.message;
    notice.className = 'notice err';
  }
});

$('recovery-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const notice = $('recovery-notice');
  notice.textContent = '';
  try {
    const { recovery_code } = await api('/api/me/recovery-code', {
      method: 'POST',
      body: { current_password: $('recovery-current').value },
    });
    $('recovery-form').reset();
    if (state.user) state.user.has_recovery_code = true;
    updateRecoveryStatusUI();
    $('recovery-code-value').textContent = recovery_code;
    $('recovery-output').classList.remove('hidden');
    notice.textContent = 'save this code now — shown once';
    notice.className = 'notice ok';
  } catch (err) {
    notice.textContent = err.status === 401 ? 'current password incorrect' : err.message;
    notice.className = 'notice err';
  }
});

$('recovery-copy-btn').addEventListener('click', () => {
  copySecretText($('recovery-code-value').textContent, $('recovery-copy-btn'));
});

$('admin-reset-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const notice = $('admin-reset-notice');
  notice.textContent = '';
  const userId = $('admin-user-select').value;
  if (!userId) return;
  try {
    const { user, temp_password } = await api(`/api/admin/users/${encodeURIComponent(userId)}/reset-password`, {
      method: 'POST',
      body: { new_password: $('admin-temp-password').value },
    });
    $('admin-temp-password').value = '';
    $('admin-temp-value').textContent = temp_password;
    $('admin-reset-output').classList.remove('hidden');
    notice.textContent = `reset ${user.username} — old sessions revoked`;
    notice.className = 'notice ok';
  } catch (err) {
    notice.textContent = err.message;
    notice.className = 'notice err';
  }
});

$('admin-copy-btn').addEventListener('click', () => {
  copySecretText($('admin-temp-value').textContent, $('admin-copy-btn'));
});

// ---- composer add-on: speech-to-text (Phase 6.5 + 6.5b server fallback) ----
// Fast path: Web Speech API (Chrome/Edge). Fallback / Opera GX: MediaRecorder
// → POST /api/stt → local faster-whisper sidecar. Transcript continues whatever
// the user already typed (snapshot on start), never innerHTML — value assignment.

const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
const LISTENING_TEXT = 'listening… speak now';
const RECORDING_TEXT = 'recording… click 🎤 again to stop';
let recognition = null;
let speechBase = '';
let speechNoticeTimer = null;
// Server-path MediaRecorder session (null when idle).
let serverRec = null; // { recorder, stream, chunks, startedAt, ... }
let micBusy = false; // true while uploading/transcribing

// Hands-free mode (server engine + auto-send ON): watch the recording stream
// for end-of-speech. After ~1.8s of silence following speech, auto-stop →
// transcribe → auto-send → roll into the next take. Mirrors the Web Speech
// persistent mode so Opera GX gets the same continuous dictation UX.
const HANDS_FREE_SILENCE_MS = 1800;
const HANDS_FREE_PEAK = 12; // same threshold as the mic level meter

function startHandsFreeMonitor(session) {
  try {
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    ctx.createMediaStreamSource(session.stream).connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    const mon = { ctx, raf: 0, heardSpeech: false, lastSoundAt: 0 };
    session.silence = mon;
    const tick = () => {
      if (serverRec !== session) return; // session ended (any teardown path)
      analyser.getByteFrequencyData(data);
      let peak = 0;
      for (const v of data) if (v > peak) peak = v;
      const now = Date.now();
      if (peak > HANDS_FREE_PEAK) {
        mon.heardSpeech = true;
        mon.lastSoundAt = now;
      } else if (mon.heardSpeech && now - mon.lastSoundAt > HANDS_FREE_SILENCE_MS) {
        session.autoStopped = true;
        stopServerDictationAndTranscribe();
        return;
      }
      mon.raf = requestAnimationFrame(tick);
    };
    mon.raf = requestAnimationFrame(tick);
  } catch {
    // Monitor is optional — manual 🎤 stop still works without it.
  }
}

function stopHandsFreeMonitor(session) {
  if (!session?.silence) return;
  cancelAnimationFrame(session.silence.raf);
  try {
    session.silence.ctx.close();
  } catch { /* already closed */ }
  session.silence = null;
}

// Notice without auto-clear — for the sticky 'listening…' state.
function speechNoticeSticky(text, ok) {
  const notice = $('speech-notice');
  notice.textContent = text;
  notice.className = ok ? 'notice ok' : 'notice err';
  clearTimeout(speechNoticeTimer);
}

// Auto-clearing notice for transient errors.
function speechNotice(text) {
  const notice = $('speech-notice');
  notice.textContent = text;
  notice.className = 'notice err';
  clearTimeout(speechNoticeTimer);
  speechNoticeTimer = setTimeout(() => {
    notice.textContent = '';
  }, 5000);
}

function resetMic() {
  const notice = $('speech-notice');
  $('mic-btn').classList.remove('active');
  $('mic-btn').textContent = '🎤'; // restore the idle glyph (it shows '…' while listening)
  recognition = null;
  dictChannelId = null; // the session binding ends with the session (Issue #6)
  micBusy = false;
  stopMicMeter();
  // Clear sticky listening/recording notices (prefix match — may include mic name).
  const t = notice.textContent || '';
  if (
    t.startsWith(LISTENING_TEXT) ||
    t.startsWith(RECORDING_TEXT) ||
    t.startsWith('transcribing')
  ) {
    notice.textContent = '';
  }
  // NOTE: the PiP window is NOT closed here — like Opera GX's pop-out, it
  // stays until the user closes it (✕ / Esc / taskbar). Captions from other
  // speakers keep streaming into it; the caption area just idles when quiet.
}

// Issue #6: switching channels mid-dictation used to leave the session live,
// so the final transcript / auto-send targeted the NEW channel (mispost).
// Stop any live session here; a result already in flight (server Whisper
// upload) is discarded by the dictChannelId guard in applyTranscript.
function stopDictationForChannelSwitch() {
  if (!recognition && !serverRec) return;
  dictChannelId = null;
  if (serverRec) {
    const session = serverRec;
    serverRec = null;
    stopHandsFreeMonitor(session);
    if (session.maxTimer) clearTimeout(session.maxTimer);
    try {
      if (session.recorder.state !== 'inactive') session.recorder.stop();
    } catch { /* already stopped */ }
    session.stream.getTracks().forEach((t) => t.stop());
  }
  if (recognition) {
    // abort() (not stop()) discards pending results instead of emitting finals.
    try {
      recognition.abort();
    } catch { /* already stopped */ }
  }
  resetMic();
  speechNotice('dictation stopped — channel switched');
}

// ---- engine preference (auto | browser | server) ----
// auto: Web Speech where it works; Opera GX / missing API → server STT.
// browser: force Web Speech only.
// server: force MediaRecorder → Whisper (any browser with mic + HTTPS).
const STT_ENGINE_KEY = 'barkSttEngine';
const sttEngineEl = $('stt-engine');

function getSttEngine() {
  const v = localStorage.getItem(STT_ENGINE_KEY) || 'auto';
  return v === 'browser' || v === 'server' || v === 'auto' ? v : 'auto';
}

function syncSttEngineUI() {
  if (sttEngineEl) sttEngineEl.value = getSttEngine();
}

// Opera GX (and plain Opera): Web Speech starts + hears audio but never returns
// text. Detect up front so auto mode skips a wasted attempt.
function browserLikelyBrokenWebSpeech() {
  return /OPR\//.test(navigator.userAgent) || /Opera/.test(navigator.userAgent);
}

function shouldUseServerStt() {
  const mode = getSttEngine();
  if (mode === 'server') return true;
  if (mode === 'browser') return false;
  // auto
  if (!SpeechRecognitionCtor) return true;
  if (browserLikelyBrokenWebSpeech()) return true;
  return false;
}

syncSttEngineUI();
if (sttEngineEl) {
  sttEngineEl.addEventListener('change', () => {
    localStorage.setItem(STT_ENGINE_KEY, sttEngineEl.value);
    updateMicStatusStrip();
    refreshSttServerStatus();
  });
}

// ---- mic device picker ----
// Web Speech listens to the system default unless audioCaptureDevice is set
// (Chrome 127+). Server path always uses the selected device via getUserMedia.
// Two selectors share the list: header dropdown + Settings — stay in sync.
const MIC_DEVICE_KEY = 'barkMicDevice';
const MIC_SELECT_IDS = ['mic-device', 'settings-mic-device'];

function selectedMicDeviceId() {
  return $('mic-device')?.value || localStorage.getItem(MIC_DEVICE_KEY) || '';
}

function audioConstraints(deviceId) {
  // Prefer the chosen device; fall back to system default when empty.
  if (deviceId) return { audio: { deviceId: { exact: deviceId } } };
  return { audio: true };
}

async function refreshMicDevices() {
  const hint = $('mic-access-hint');
  if (!navigator.mediaDevices?.enumerateDevices) {
    updateMicStatusStrip({ perm: 'n/a', devices: 0 });
    return null;
  }
  // Insecure context (plain http over the tailnet) blocks the mic entirely —
  // name it before anything else so the fix is obvious.
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    hint.textContent =
      `mic needs HTTPS — open https://${location.host}/ instead of http://`;
    hint.classList.remove('hidden');
    updateMicStatusStrip({ https: false });
    return null;
  }
  let denied = false;
  let permState = 'unknown';
  try {
    if (navigator.permissions?.query) {
      permState = (await navigator.permissions.query({ name: 'microphone' })).state;
    }
  } catch { /* permissions API doesn't cover microphone here */ }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch((err) => {
      // Chrome remembers a past denial for this site and stops prompting —
      // that leaves the dropdown empty and recognition dead until the user
      // re-allows via the address-bar padlock. Surface it instead of silence.
      denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
      return null;
    });
    stream?.getTracks().forEach((t) => t.stop());
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === 'audioinput'
    );
    for (const id of MIC_SELECT_IDS) {
      const select = $(id);
      if (!select) continue;
      select.textContent = '';
      select.add(new Option('Default (system mic)', ''));
      devices.forEach((d, i) => {
        if (d.deviceId) select.add(new Option(d.label || `microphone ${i + 1}`, d.deviceId));
      });
      const saved = localStorage.getItem(MIC_DEVICE_KEY);
      if (saved && [...select.options].some((o) => o.value === saved)) select.value = saved;
      select.classList.remove('hidden');
    }
    if (denied) {
      hint.textContent =
        `mic permission: DENIED (browser state "${permState}"). Click the padlock in the address bar → Site settings → Microphone → Allow, then press "request mic access".`;
      hint.classList.remove('hidden');
    } else if (devices.length === 0) {
      hint.textContent = `mic permission: ${permState} — no microphone detected. If you just allowed it, press "request mic access" again; otherwise check Windows Settings → System → Sound → Input.`;
      hint.classList.remove('hidden');
    } else {
      hint.textContent = `mic permission: ${permState} — ${devices.length} mic(s) detected.`;
      hint.classList.remove('hidden');
    }
    updateMicStatusStrip({ perm: denied ? 'denied' : permState, devices: devices.length });
    return $('mic-device');
  } catch {
    hint.textContent = 'microphone detection unavailable in this browser';
    hint.classList.remove('hidden');
    updateMicStatusStrip({ perm: 'error', devices: 0 });
    return null; // no mediaDevices / broken — fall back to the default mic
  }
}

// Status strip in Mic Setup: HTTPS · permission · device count · engine mode.
function updateMicStatusStrip(partial = {}) {
  const el = $('mic-status-strip');
  if (!el) return;
  const httpsOk =
    partial.https !== undefined
      ? partial.https
      : location.protocol === 'https:' ||
        location.hostname === 'localhost' ||
        location.hostname === '127.0.0.1';
  const perm = partial.perm ?? '—';
  const devices = partial.devices !== undefined ? partial.devices : '—';
  const engine = getSttEngine();
  const engineLabel =
    engine === 'server'
      ? 'server Whisper'
      : engine === 'browser'
        ? 'browser Web Speech'
        : browserLikelyBrokenWebSpeech()
          ? 'auto → server (Opera)'
          : 'auto';
  el.textContent = [
    `HTTPS: ${httpsOk ? 'ok' : 'needed'}`,
    `permission: ${perm}`,
    `mics: ${devices}`,
    `engine: ${engineLabel}`,
    `browser: ${browserName()}`,
  ].join(' · ');
}

async function refreshSttServerStatus() {
  const el = $('stt-server-status');
  if (!el) return;
  try {
    const h = await api('/api/stt/health');
    if (!h.enabled) {
      el.textContent =
        'server STT: off (host: set STT_ENABLED=1 and run stt/sidecar.py — see stt/README.md)';
      return;
    }
    if (h.ready) {
      el.textContent = `server STT: ready (${h.engine || 'whisper'}${h.model ? ' / ' + h.model : ''}, max ${h.max_seconds}s)`;
    } else {
      el.textContent = `server STT: enabled but sidecar down — ${h.error || 'unreachable'}`;
    }
  } catch (err) {
    el.textContent = `server STT: status check failed (${err.message})`;
  }
}

// Explicit "request mic access" button: runs in a user gesture so Chrome shows
// the permission prompt when the state is 'prompt'. A PERMANENT denial cannot
// be overridden by a request — only the address-bar padlock can — so detect it
// first and say so instead of silently failing.
$('mic-request-btn').addEventListener('click', async () => {
  const hint = $('mic-access-hint');
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    hint.textContent = 'you are on http:// — the mic requires https. Redirecting…';
    hint.classList.remove('hidden');
    location.replace('https://' + location.host + location.pathname + location.search);
    return;
  }
  let pstate = 'unknown';
  try {
    pstate = (await navigator.permissions.query({ name: 'microphone' })).state;
  } catch { /* permissions API unavailable for microphone */ }
  if (pstate === 'denied') {
    hint.textContent =
      "This browser has this site permanently denied — a request can't override that. Click the padlock in the address bar → Site settings → Microphone → Allow, then press this button again.";
    hint.classList.remove('hidden');
    return;
  }
  $('mic-request-btn').textContent = 'requesting…';
  await refreshMicDevices();
  await refreshSttServerStatus();
  $('mic-request-btn').textContent = 'request mic access';
});

// Keep both selectors in sync; remember the choice.
for (const id of MIC_SELECT_IDS) {
  const node = $(id);
  if (!node) continue;
  node.addEventListener('change', () => {
    localStorage.setItem(MIC_DEVICE_KEY, $(id).value);
    for (const other of MIC_SELECT_IDS) {
      if (other !== id && $(other)) $(other).value = $(id).value;
    }
  });
}

// Test mic: 3s level meter only (no STT) so users can verify capture + device.
$('mic-test-btn').addEventListener('click', async () => {
  if (micBusy || recognition || serverRec) {
    speechNotice('stop dictation first, then test mic');
    return;
  }
  const select = await refreshMicDevices();
  const deviceId = select ? select.value : selectedMicDeviceId();
  const deviceLabel = select?.selectedOptions?.[0]?.textContent ?? '';
  speechNoticeSticky(`test mic${deviceLabel ? ' — ' + deviceLabel : ''}… speak`, true);
  meterSawAudio = false;
  await startMicMeter(deviceId, 'test mic');
  setTimeout(() => {
    stopMicMeter();
    if (meterSawAudio) {
      speechNoticeSticky('test mic: audio OK — this device is sending sound', true);
      setTimeout(() => {
        if ($('speech-notice').textContent.startsWith('test mic:')) $('speech-notice').textContent = '';
      }, 3500);
    } else {
      speechNotice('test mic: no audio — pick another device or check Windows input');
    }
  }, 3000);
});


// ---- dictation pop-out (live captions, picture-in-picture) ----
// Person A dictates; interim text streams over the socket as 'dictate:update'
// and EVERY member of the channel sees a floating PiP window with the live
// caption + the channel's chat log. Final captions auto-post as messages.
// Real PiP via documentPictureInPicture (Chrome 116+); the in-page
// #dictate-pip overlay is the fallback. Both surfaces share the same ids.
let pipWindow = null;
let pipCaptionEl = null;
let pipLogEl = null;
let dictSession = null; // current caption session id (new speaker clears the caption)
let dictChannelId = null; // channel the live dictation session is bound to (Issue #6)

const PIT_PIP_CSS = `
  html, body { margin: 0; height: 100%; }
  body { font-family: system-ui, -apple-system, sans-serif; background: linear-gradient(160deg, rgba(18,22,36,0.97), rgba(28,22,44,0.97));
    color: #eee; border-radius: 16px; overflow: hidden; border: 1px solid rgba(255,255,255,0.14);
    box-shadow: inset 0 1px 0 rgba(255,255,255,0.08); display: flex; flex-direction: column; box-sizing: border-box; }
  #dictate-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: #a78bfa;
    padding: 9px 14px 0; display: flex; align-items: center; gap: 6px; }
  #dictate-title::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: linear-gradient(135deg,#8b5cf6,#ec4899);
    box-shadow: 0 0 8px rgba(139,92,246,0.8); }
  #dictate-caption { margin: 8px 12px 4px; padding: 10px 12px; min-height: 44px; max-height: 120px; overflow-y: auto;
    background: rgba(139,92,246,0.14); border: 1px solid rgba(139,92,246,0.4); border-radius: 12px;
    font-size: 14px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
  #dictate-caption:empty { display: none; }
  #dictate-log { margin: 0 12px; padding: 6px 4px; max-height: 96px; overflow-y: auto;
    border-top: 1px solid rgba(255,255,255,0.1); font-size: 12px; color: #bcc; }
  #dictate-log .dl-line { white-space: pre-wrap; word-break: break-word; margin-bottom: 3px; }
  #dictate-log .dl-name { color: #bf94ff; font-weight: 600; }
  .dictate-actions { display: flex; justify-content: flex-end; padding: 4px 12px 10px; }
  .dictate-actions button { padding: 5px 12px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.18);
    background: rgba(255,255,255,0.08); color: #ddd; font-size: 12px; cursor: pointer; }
  .dictate-actions button:hover { background: rgba(255,255,255,0.16); }
`;

function pipSurface() {
  return pipWindow ? pipWindow.document : document;
}

function pipOpen() {
  return !!pipWindow || !$('dictate-pip').classList.contains('hidden');
}

// Wires caption/log/close into a floating window's document. Shared by the
// native Document PiP path and the window.open fallback. Returns true when
// the wiring succeeded — on failure the caller closes the raw window so a
// blank floating window can never be left behind.
function wirePipDoc(win) {
  const doc = win.document;
  doc.head.appendChild(Object.assign(doc.createElement('style'), { textContent: PIT_PIP_CSS }));
  doc.body.appendChild(
    Object.assign(doc.createElement('div'), {
      innerHTML: /* static chrome only, no user data */ `
        <div id="dictate-title">barkbarkbark — live captions</div>
        <div id="dictate-caption"></div>
        <div id="dictate-log"></div>
        <div class="dictate-actions"><button id="dictate-close">close ✕</button></div>`,
    })
  );
  doc.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDictatePip();
  });
  win.addEventListener('pagehide', () => {
    pipWindow = null;
    pipCaptionEl = pipLogEl = null;
  });
  pipCaptionEl = doc.getElementById('dictate-caption');
  pipLogEl = doc.getElementById('dictate-log');
  doc.getElementById('dictate-close').onclick = closeDictatePip;
  if (!pipCaptionEl || !pipLogEl) return false;
  pipCaptionEl.textContent = '';
  return true;
}

async function adoptPip(win) {
  try {
    if (!wirePipDoc(win)) throw new Error('pip content build failed');
    await loadPipLog();
    pipWindow = win; // adopt only after everything is wired
    $('dictate-pip').classList.add('hidden'); // overlay no longer needed
    return true;
  } catch (err) {
    try { win.close(); } catch { /* already gone */ }
    pipWindow = null;
    pipFailReason = err?.message || 'unknown error';
    console.warn('pip:', err.message);
    return false;
  }
}

// Open a floating window, Opera-GX-style (draggable, resizable, always on top
// where the browser supports it). REQUIRES a user gesture — captions arrive
// over the socket and are NOT one, so this only runs from clicks.
async function openRealPip() {
  pipFailReason = '';
  if (pipWindow) return true; // never open a second floating window
  if (window.documentPictureInPicture?.requestWindow) {
    try {
      const win = await window.documentPictureInPicture.requestWindow({ width: 340, height: 280 });
      return await adoptPip(win);
    } catch (err) {
      pipFailReason = err?.name === 'SecurityError' ? 'browser blocked it (pop-out needs a direct click)' : err?.message || 'unknown error';
      console.warn('pip:', err.message);
    }
  }
  // No Document PiP API (Opera GX, Firefox, older Chromium) — fall back to a
  // plain window: real title bar, taskbar entry, close button, movable. Not
  // always-on-top, but a genuine floating window in every browser.
  const win = window.open('', 'barkbarkbark captions', 'width=380,height=340,resizable=yes');
  if (win) {
    win.document.title = 'barkbarkbark — live captions';
    const ok = await adoptPip(win);
    if (ok) return true;
  }
  pipFailReason = 'this browser has no Document Picture-in-Picture API (needs Chrome/Edge/Opera 116+), and the fallback window was blocked — enable the flag in Opera (opera://flags/#document-picture-in-picture) or use Chrome/Edge';
  return false;
}

// Best-effort browser identification for actionable PiP diagnostics.
function browserName() {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua) || /Opera/.test(ua)) return 'Opera/Opera GX';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'unknown browser';
}

let pipFailReason = '';

async function ensureDictatePip() {
  if (pipOpen()) return;
  // Captions arrive over the socket — NO user gesture, so the real PiP cannot
  // open here. Show the in-page overlay instantly (it behaves the same) and
  // offer the ⧉ pop-out button for the true floating window.
  $('dictate-pip').classList.remove('hidden');
  pipCaptionEl = $('dictate-caption');
  pipLogEl = $('dictate-log');
  $('dictate-close').onclick = closeDictatePip;
  $('dictate-close').textContent = 'close ✕';
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('dictate-pip').classList.contains('hidden')) closeDictatePip();
  });
  $('dictate-popout').onclick = async () => {
    const ok = await openRealPip();
    if (!ok) {
      // Tell the user WHICH case it is: missing API (old/non-Chromium browser)
      // vs. a thrown error (blocked, gesture policy, etc.).
      const reason = pipFailReason || 'the API is unavailable';
      $('dictate-title').textContent = `floating window unavailable — ${reason} (${browserName()}). In-page overlay is active instead.`;
      setTimeout(() => {
        $('dictate-title').textContent = 'dictate';
      }, 6000);
    }
  };
  pipCaptionEl.textContent = '';
  await loadPipLog();
}

function closeDictatePip() {
  if (pipWindow) {
    try { pipWindow.close(); } catch { /* already gone */ }
    pipWindow = null;
  }
  $('dictate-pip').classList.add('hidden');
  pipCaptionEl = pipLogEl = null;
}

// Never leave an orphaned floating window behind: when the page unloads
// (refresh, tab close, Opera session restore), kill the pop-out first so the
// browser can't resurrect it as a stuck window on the next start.
window.addEventListener('beforeunload', () => {
  if (pipWindow) {
    try { pipWindow.close(); } catch { /* already gone */ }
  }
});

async function loadPipLog() {
  if (!pipLogEl || !state.channel) return;
  pipLogEl.textContent = '';
  try {
    const msgs = await api(`/api/channels/${state.channel.id}/messages?limit=10`);
    for (const m of msgs) appendPipLog(m);
  } catch { /* log stays empty */ }
}

function appendPipLog(m) {
  if (!pipLogEl || !state.channel || m.channel_id !== state.channel.id) return;
  const name = m.user?.display_name || m.user?.username || '?';
  const line = document.createElement('div');
  line.className = 'dl-line';
  const nameEl = document.createElement('span');
  nameEl.className = 'dl-name';
  nameEl.textContent = name;
  nameEl.style.color = userColor(m.user?.username || name);
  const body = document.createElement('span');
  body.textContent = ` ${m.body || ''}`;
  line.append(nameEl, body);
  pipLogEl.appendChild(line);
  pipLogEl.scrollTop = pipLogEl.scrollHeight;
}

// Incoming live caption (mine or someone else's in the current channel).
async function onDictateUpdate(d) {
  if (!state.channel || d.channel_id !== state.channel.id) return;
  // Await the PiP: the first caption often arrives while the window is still
  // opening, and setting text before pipCaptionEl exists silently drops it.
  await ensureDictatePip();
  if (d.session && d.session !== dictSession) {
    dictSession = d.session;
    pipCaptionEl.textContent = '';
  }
  if (!d.final) {
    const name = d.user?.display_name || d.user?.username || 'speaker';
    pipCaptionEl.textContent = `${name}: ${d.text}`;
  }
  // final captions stay visible; the posted message lands in the log via message:new
}

// Manual pop-out: the composer button runs in a user gesture, so it can open
// the REAL floating window (falls back to the overlay if unsupported). The
// auto-open path (captions) can only show the overlay — see ensureDictatePip.
$('pip-btn').addEventListener('click', async () => {
  if (pipOpen()) {
    closeDictatePip();
    return;
  }
  const ok = await openRealPip();
  if (!ok) {
    await ensureDictatePip();
    // surface the reason (old browser vs. blocked) in the overlay title
    $('dictate-title').textContent = `floating window unavailable — ${pipFailReason || 'API missing'} (${browserName()}). In-page overlay is active instead.`;
  }
});

// ---- dictation auto-send ----
// On: the final transcript posts to the channel immediately (Opera-GX-style
// captioning to the log). Off (default): text stays in the composer for review.
// Two controls stay in sync: the composer button and the settings checkbox.
const AUTOSEND_KEY = 'barkDictateAutosend';
const autosendEl = $('dictate-autosend');
const autosendBtn = $('dictate-autosend-btn');

function syncAutosendUI() {
  autosendEl.checked = localStorage.getItem(AUTOSEND_KEY) === '1';
  autosendBtn.classList.toggle('active', autosendEl.checked);
  autosendBtn.textContent = autosendEl.checked ? 'auto-send: on' : 'auto-send: off';
}

// Stop any active recognition (onend resets the mic UI). Called when auto-send
// is turned off mid-dictation — the running session captured the old flag and
// would otherwise keep auto-sending.
function stopDictation() {
  // Browser Web Speech session.
  if (recognition) {
    try {
      recognition.stop();
    } catch {
      resetMic();
    }
  }
  // Server MediaRecorder session — stop without uploading if user toggles
  // auto-send off mid-capture (they can hit mic again intentionally).
  if (serverRec) {
    try {
      stopHandsFreeMonitor(serverRec);
      if (serverRec.maxTimer) clearTimeout(serverRec.maxTimer);
      if (serverRec.recorder.state !== 'inactive') serverRec.recorder.stop();
      serverRec.stream.getTracks().forEach((t) => t.stop());
    } catch { /* already stopped */ }
    serverRec = null;
    resetMic();
  }
}

syncAutosendUI();
autosendEl.addEventListener('change', () => {
  localStorage.setItem(AUTOSEND_KEY, autosendEl.checked ? '1' : '0');
  syncAutosendUI();
  if (!autosendEl.checked) stopDictation();
});
autosendBtn.addEventListener('click', () => {
  autosendEl.checked = !autosendEl.checked;
  localStorage.setItem(AUTOSEND_KEY, autosendEl.checked ? '1' : '0');
  syncAutosendUI();
  if (!autosendEl.checked) stopDictation();
});

// ---- mic level meter ----
// Definitive "why is there no transcript" diagnostic: measure whether audio
// actually reaches the browser while listening. Flat 0 level = Windows/browser
// is not getting audio from the selected mic (pick another in the dropdown);
// level > 0 with no transcript = browser speech service (or Whisper) failing.
let meterCtx = null;
let meterAnalyser = null;
let meterRaf = null;
let meterStream = null; // keep tracks so stopMicMeter can release the device
let meterLabelPrefix = LISTENING_TEXT;

let meterSawAudio = false; // did the mic level meter ever pick up sound this session?

async function startMicMeter(deviceId, labelPrefix) {
  try {
    stopMicMeter(); // release any prior meter stream before opening a new one
    meterLabelPrefix = labelPrefix || LISTENING_TEXT;
    meterStream = await navigator.mediaDevices.getUserMedia(audioConstraints(deviceId));
    meterCtx = new AudioContext();
    const src = meterCtx.createMediaStreamSource(meterStream);
    meterAnalyser = meterCtx.createAnalyser();
    meterAnalyser.fftSize = 256;
    src.connect(meterAnalyser);
    const data = new Uint8Array(meterAnalyser.frequencyBinCount);
    const notice = $('speech-notice');
    const tick = () => {
      if (!meterAnalyser) return;
      meterAnalyser.getByteFrequencyData(data);
      let peak = 0;
      for (const v of data) if (v > peak) peak = v;
      if (peak > 12) {
        meterSawAudio = true;
        // Preserve sticky class; only rewrite text when we own the notice.
        if (notice.className.includes('ok') || notice.className.includes('err')) {
          notice.textContent = `${meterLabelPrefix} — mic level ▂▄▆ ${Math.round((peak / 255) * 100)}%`;
        }
      }
      meterRaf = requestAnimationFrame(tick);
    };
    meterRaf = requestAnimationFrame(tick);
  } catch {
    // meter is optional — recognition / recording proceeds regardless
  }
}

function stopMicMeter() {
  if (meterRaf) cancelAnimationFrame(meterRaf);
  meterRaf = null;
  meterAnalyser = null;
  if (meterStream) {
    meterStream.getTracks().forEach((t) => t.stop());
    meterStream = null;
  }
  if (meterCtx) {
    try { meterCtx.close(); } catch { /* already closed */ }
    meterCtx = null;
  }
}

// Apply a final transcript to the composer (and optional auto-send / PiP caption).
async function applyTranscript(transcript, { final = true } = {}) {
  const input = $('composer-input');
  const body = (transcript || '').trim();
  // Issue #6: target the channel the dictation STARTED in, never whatever is
  // open now. Switching channels mid-session (or mid-upload) drops the
  // transcript instead of misposting it to the new channel.
  const channelId = dictChannelId;
  if (channelId === null || channelId !== (state.channel?.id ?? null)) {
    if (final && body) speechNotice('dictation discarded — channel was switched');
    return;
  }
  if (state.channel && state.socket) {
    state.socket.emit('dictate', {
      channel_id: channelId,
      text: transcript || '',
      final: !!final,
      session: dictSession,
    });
  }
  if (!final) {
    input.value = speechBase + (transcript || '');
    input.setSelectionRange(input.value.length, input.value.length);
    return;
  }
  if (!body) {
    speechNotice('no speech recognized — try again closer to the mic');
    return;
  }
  if (autosendEl.checked && state.channel) {
    try {
      await api(`/api/channels/${channelId}/messages`, {
        method: 'POST',
        body: { body },
      });
      input.value = speechBase;
    } catch (err) {
      console.warn('dictate send:', err.message);
      // Never fail silently: the text stays in the composer either way, but
      // the user must be able to tell auto-send was attempted and rejected.
      speechNotice(`auto-send failed (${err.message}) — text left in the composer`);
      input.value = speechBase + transcript;
    }
  } else {
    input.value = speechBase + transcript;
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

// ---- server STT path (MediaRecorder → POST /api/stt) ----
// Toggle: click to start recording, click again to stop + transcribe.
// Works in Opera GX and any browser with getUserMedia + MediaRecorder.

function pickRecorderMime() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ];
  if (!window.MediaRecorder) return '';
  for (const t of candidates) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return ''; // let the browser pick
}

async function startServerDictation(deviceId, deviceLabel) {
  if (!navigator.mediaDevices?.getUserMedia) {
    speechNotice('mic capture not available in this browser');
    return;
  }
  if (!window.MediaRecorder) {
    speechNotice('MediaRecorder not available — cannot use server STT in this browser');
    return;
  }
  const stream = await navigator.mediaDevices.getUserMedia(audioConstraints(deviceId));
  const mime = pickRecorderMime();
  const recorder = mime
    ? new MediaRecorder(stream, { mimeType: mime })
    : new MediaRecorder(stream);
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };
  serverRec = {
    recorder,
    stream,
    chunks,
    startedAt: Date.now(),
    mime: recorder.mimeType || mime || 'audio/webm',
    maxTimer: null,
    deviceId,
    deviceLabel,
    channelId: state.channel?.id ?? null,
    autoStopped: false, // true when silence/max-length stopped the take (hands-free)
    silence: null,
  };
  recorder.start(250); // timeslice so short clips still get data on stop
  dictSession = Math.random().toString(36).slice(2);
  dictChannelId = state.channel?.id ?? null; // bind the session to this channel (Issue #6)
  speechBase = $('composer-input').value;
  // Hands-free takes say what they do: listen, and a pause sends. Keep the
  // LISTENING_TEXT prefix so resetMic() can clear the sticky (prefix match).
  const label =
    (autosendEl.checked
      ? LISTENING_TEXT + ' — hands-free: pause to send'
      : RECORDING_TEXT) + (deviceLabel ? ` — ${deviceLabel}` : '');
  $('mic-btn').classList.add('active');
  $('mic-btn').textContent = '⏹';
  speechNoticeSticky(label, true);
  meterSawAudio = false;
  // Meter from the same stream's device (open a second track for level only).
  startMicMeter(deviceId, label);
  if (autosendEl.checked) startHandsFreeMonitor(serverRec);
  // Hard stop so a forgotten recording cannot fill the STT_MAX_BYTES budget.
  // In hands-free mode this just ends the take — the next one starts right after.
  const maxMs = 30_000;
  serverRec.maxTimer = setTimeout(() => {
    if (serverRec) {
      serverRec.autoStopped = true;
      speechNoticeSticky('max length — stopping and transcribing…', true);
      stopServerDictationAndTranscribe();
    }
  }, maxMs);
}

async function stopServerDictationAndTranscribe() {
  if (!serverRec) return;
  const session = serverRec;
  serverRec = null;
  stopHandsFreeMonitor(session);
  if (session.maxTimer) clearTimeout(session.maxTimer);
  micBusy = true;
  stopMicMeter();
  speechNoticeSticky('transcribing… (server Whisper)', true);
  $('mic-btn').textContent = '…';

  const blob = await new Promise((resolve) => {
    session.recorder.onstop = () => {
      resolve(new Blob(session.chunks, { type: session.mime || 'audio/webm' }));
    };
    try {
      if (session.recorder.state !== 'inactive') session.recorder.stop();
      else resolve(new Blob(session.chunks, { type: session.mime || 'audio/webm' }));
    } catch {
      resolve(new Blob(session.chunks, { type: session.mime || 'audio/webm' }));
    }
  });
  session.stream.getTracks().forEach((t) => t.stop());

  const elapsed = (Date.now() - session.startedAt) / 1000;
  if (blob.size < 256) {
    resetMic();
    speechNotice(
      meterSawAudio
        ? 'recording too short — hold a bit longer, then click 🎤 again'
        : 'no audio captured — check the mic dropdown and Windows input device'
    );
    return;
  }
  if (elapsed < 0.35) {
    resetMic();
    speechNotice('recording too short — click 🎤, speak, then click again to stop');
    return;
  }

  try {
    const fd = new FormData();
    const ext = (session.mime || '').includes('ogg')
      ? 'ogg'
      : (session.mime || '').includes('mp4')
        ? 'm4a'
        : 'webm';
    fd.append('audio', blob, `dictate.${ext}`);
    // Prefer short BCP-47 primary subtag for Whisper (en from en-US).
    const lang = (navigator.language || 'en').split('-')[0];
    if (lang) fd.append('lang', lang);

    const res = await fetch('/api/stt', { method: 'POST', body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      resetMic();
      if (res.status === 503) {
        speechNotice(
          data.error ||
            'server STT unavailable — start stt/sidecar.py and set STT_ENABLED=1 (see Mic Setup)'
        );
      } else {
        speechNotice(data.error || `STT failed (${res.status})`);
      }
      return;
    }
    const text = (data.text || '').trim();
    if (session.autoStopped && !text) {
      // Hands-free take with nothing recognized (cough, noise, mumble) — not
      // an error and NOT a loop-breaker: just roll into the next take.
      resetMic();
    } else {
      await applyTranscript(data.text || '', { final: true });
      resetMic();
    }
    // Don't clobber an error notice (e.g. auto-send failed) with "transcribed".
    const noticeHasError = $('speech-notice').className.includes('err');
    if (text && !noticeHasError) {
      speechNoticeSticky(
        `transcribed${data.duration_ms ? ` in ${Math.round(data.duration_ms / 100) / 10}s` : ''}`,
        true
      );
      setTimeout(() => {
        const n = $('speech-notice');
        if (n.textContent.startsWith('transcribed')) n.textContent = '';
      }, 2500);
    }
    // Hands-free continuous mode: a silence/max-length auto-stop rolls straight
    // into the next take — but only while auto-send is still on, the channel
    // didn't change, and this take didn't end in an error (no error loop).
    if (
      session.autoStopped &&
      !noticeHasError &&
      autosendEl.checked &&
      state.channel &&
      state.channel.id === session.channelId
    ) {
      startServerDictation(session.deviceId, session.deviceLabel);
    }
  } catch (err) {
    resetMic();
    speechNotice(`STT request failed: ${err.message}`);
  }
}

// ---- browser Web Speech path ----
async function startBrowserDictation(deviceId, deviceLabel) {
  if (!SpeechRecognitionCtor) {
    speechNotice('speech not supported — switch Mic Setup engine to "server"');
    return;
  }
  const input = $('composer-input');
  recognition = new SpeechRecognitionCtor();
  recognition.lang = navigator.language;
  recognition.interimResults = true;
  // Persistent mode: with auto-send ON the recognizer never stops — each
  // finished sentence posts automatically and the mic keeps listening.
  const persistent = autosendEl.checked;
  let dictSentLen = 0; // chars of the accumulated transcript already sent
  recognition.continuous = persistent;
  // Chrome 127+ only; other engines ignore and use the default mic.
  if (deviceId) recognition.audioCaptureDevice = deviceId;
  speechBase = input.value;
  dictSession = Math.random().toString(36).slice(2);
  dictChannelId = state.channel?.id ?? null; // bind the session to this channel (Issue #6)
  const listeningText = LISTENING_TEXT + (deviceLabel ? ` — ${deviceLabel}` : '');
  let heardAnything = false;
  $('mic-btn').classList.add('active');
  $('mic-btn').textContent = '…';
  speechNoticeSticky(listeningText, true);
  meterSawAudio = false;
  startMicMeter(deviceId, listeningText);
  recognition.onstart = () => {
    $('mic-btn').classList.add('active');
    $('mic-btn').textContent = '…';
    speechNoticeSticky(listeningText, true);
  };
  const trace = (ev, msg) => console.warn(`[speech:${ev}]`, msg);
  recognition.onaudiostart = () => trace('audiostart', 'capturing audio');
  recognition.onspeechstart = () => {
    trace('speechstart', 'speech detected, transcribing');
    speechNoticeSticky(`${listeningText} · transcribing…`, true);
  };
  recognition.onnomatch = () => {
    trace('nomatch', 'no speech recognized');
    speechNotice('no speech recognized — speak closer to the mic, or try a different mic');
  };
  recognition.onresult = (e) => {
    // Stale session after a channel switch — drop it (Issue #6).
    if (dictChannelId !== (state.channel?.id ?? null)) return;
    heardAnything = true;
    let transcript = '';
    let isFinal = false;
    for (const result of e.results) {
      transcript += result[0].transcript;
      isFinal = result.isFinal;
    }
    trace('result', `got ${transcript.length} chars${isFinal ? ' (final)' : ''}`);
    // Persistent mode (auto-send ON): the recognizer stays live; each finished
    // sentence posts immediately and the next one starts fresh. dictSentLen
    // tracks how much of the accumulated transcript was already sent, so only
    // the current utterance is shown/sent.
    const current = persistent ? transcript.slice(dictSentLen) : transcript;
    // Live caption to every member of the channel (including the echo to me —
    // that's what opens my own PiP).
    state.socket.emit('dictate', {
      channel_id: dictChannelId,
      text: current,
      final: isFinal,
      session: dictSession,
    });
    if (isFinal) {
      if (persistent) {
        const body = current.trim();
        if (body) {
          // Auto-send: the finished sentence posts to the channel immediately.
          trace('final', 'auto-sending (persistent)');
          api(`/api/channels/${dictChannelId}/messages`, { method: 'POST', body: { body } }).catch(
            (err) => console.warn('dictate send:', err.message)
          );
        }
        dictSentLen = transcript.length;
        // Fresh caption session so listeners' PiP resets for the next sentence.
        dictSession = Math.random().toString(36).slice(2);
        input.value = '';
      } else {
        // Keep the dictated text in the composer for review — the user hits send.
        // (Non-persistent + auto-send uses applyTranscript so server path matches.)
        if (autosendEl.checked) {
          applyTranscript(transcript, { final: true });
        } else {
          trace('final', 'text in composer, waiting for send');
          input.value = speechBase + transcript;
          input.setSelectionRange(input.value.length, input.value.length);
        }
      }
      return;
    }
    input.value = persistent ? current : speechBase + transcript;
    input.setSelectionRange(input.value.length, input.value.length);
  };
  recognition.onend = () => {
    if (!heardAnything) {
      trace('end', `no results; mic audio captured: ${meterSawAudio}`);
      // Point Opera / broken Web Speech users at server engine (Phase 6.5b).
      speechNotice(
        meterSawAudio
          ? 'browser speech returned nothing — open Settings → Mic Setup → engine: server (Whisper), or use Chrome/Edge'
          : 'no audio reached the browser — check the mic dropdown and Windows Settings → System → Sound → Input'
      );
    }
    resetMic();
  };
  recognition.onerror = (e) => {
    resetMic();
    if (e.error === 'aborted') return;
    if (
      (e.error === 'not-allowed' || e.error === 'service-not-allowed') &&
      location.protocol !== 'https:' &&
      location.hostname !== 'localhost' &&
      location.hostname !== '127.0.0.1'
    ) {
      speechNotice(
        `mic blocked on http — open https://${location.host}/`
      );
      return;
    }
    trace('error', e.error);
    if (e.error === 'network' || e.error === 'service-not-allowed') {
      speechNotice(
        `speech service ${e.error} — try Mic Setup engine: server, or Chrome/Edge`
      );
      return;
    }
    speechNotice(`speech recognition error: ${e.error}`);
  };
  try {
    recognition.start();
  } catch (err) {
    resetMic();
    speechNotice(`could not start speech recognition: ${err.message}`);
  }
}

// Mic button: routes to browser Web Speech or server MediaRecorder based on
// Mic Setup engine mode (auto detects Opera GX → server).
$('mic-btn').addEventListener('click', async () => {
  if (!state.channel) {
    speechNotice('open a chat first');
    return;
  }
  if (micBusy) {
    speechNotice('still transcribing… hang on');
    return;
  }
  // Stop server recording → upload + Whisper.
  if (serverRec) {
    await stopServerDictationAndTranscribe();
    return;
  }
  // Stop browser recognition.
  if (recognition) {
    try {
      recognition.stop();
    } catch {
      resetMic();
    }
    return;
  }

  const select = await refreshMicDevices();
  const deviceId = select ? select.value : selectedMicDeviceId();
  const deviceLabel = select?.selectedOptions?.[0]?.textContent ?? '';

  if (shouldUseServerStt()) {
    try {
      await startServerDictation(deviceId, deviceLabel);
    } catch (err) {
      resetMic();
      speechNotice(`could not start recording: ${err.message}`);
    }
    return;
  }
  await startBrowserDictation(deviceId, deviceLabel);
});

// Initial status strip (logged-out is fine — values still useful).
updateMicStatusStrip();

init();
