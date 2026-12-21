// barkbarkbark — Express 5 + Socket.IO 4. Serves public/ and uploads/, plus /api routes.
// Binds 127.0.0.1 by default; Tailscale serve proxies the tailnet to this port.
import { createServer as createHttpServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { Server } from 'socket.io';
import bcrypt from 'bcryptjs';

import { db, listTables } from './db.js';
import {
  createSession,
  defaultAvatar,
  deleteSession,
  generateRecoveryCode,
  generateTempPassword,
  normalizeRecoveryCode,
  parseCookies,
  requireAdmin,
  requireAuth,
  revokeUserSessions,
  SESSION_COOKIE,
  toPublicUser,
  userFromRequest,
} from './auth.js';
import {
  addMember,
  createChannel,
  createServer,
  deleteServer,
  getChannel,
  getServer,
  isMember,
  listChannels,
  listDmsForUser,
  listServersForUser,
  openDm,
  setDisplayName,
} from './groups.js';
import {
  countPins,
  createMessage,
  editMessage,
  getMessage,
  listMessages,
  listPins,
  PIN_CAP,
  setPinned,
  softDeleteMessage,
  updateMessagePreview,
} from './messages.js';
import { unfurlBody } from './preview.js';
import { searchGifs } from './giphy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '127.0.0.1';
const AVATARS_DIR = path.join(__dirname, '..', 'uploads', 'avatars');
fs.mkdirSync(AVATARS_DIR, { recursive: true });

// ---- server STT (Phase 6.5b) — optional faster-whisper sidecar on localhost ----
// Node stays free of native STT deps: it only proxies auth'd audio. Sidecar is
// started separately (see stt/README.md). Disabled unless STT_ENABLED is truthy.
const STT_ENABLED = /^(1|true|yes)$/i.test(String(process.env.STT_ENABLED ?? ''));
const STT_SIDECAR_URL = process.env.STT_SIDECAR_URL || 'http://127.0.0.1:8091/transcribe';
const STT_MAX_BYTES = Number(process.env.STT_MAX_BYTES ?? 5 * 1024 * 1024);
const STT_MAX_SECONDS = Number(process.env.STT_MAX_SECONDS ?? 30); // client-side guidance

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

// Scaffold health check — also surfaces the schema so Phase 1 is provable.
// STT fields let the Mic Setup panel show "server ready" without a separate call
// when the sidecar is up; failures stay non-fatal so /api/health never 500s.
app.get('/api/health', async (req, res) => {
  const payload = {
    ok: true,
    tables: listTables(),
    stt: {
      enabled: STT_ENABLED,
      max_bytes: STT_MAX_BYTES,
      max_seconds: STT_MAX_SECONDS,
      sidecar: null,
    },
  };
  if (STT_ENABLED) {
    try {
      const healthUrl = STT_SIDECAR_URL.replace(/\/transcribe\/?$/, '/health');
      const r = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
      payload.stt.sidecar = r.ok ? await r.json() : { ok: false, status: r.status };
    } catch (err) {
      payload.stt.sidecar = { ok: false, error: err.message };
    }
  }
  res.json(payload);
});

// Dedicated STT status for the settings panel (same shape, always 200).
app.get('/api/stt/health', requireAuth, async (req, res) => {
  if (!STT_ENABLED) {
    return res.json({
      enabled: false,
      ready: false,
      max_bytes: STT_MAX_BYTES,
      max_seconds: STT_MAX_SECONDS,
      error: 'STT_ENABLED is off on the server',
    });
  }
  try {
    const healthUrl = STT_SIDECAR_URL.replace(/\/transcribe\/?$/, '/health');
    const r = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) {
      return res.json({
        enabled: true,
        ready: false,
        max_bytes: STT_MAX_BYTES,
        max_seconds: STT_MAX_SECONDS,
        error: `sidecar HTTP ${r.status}`,
      });
    }
    const body = await r.json();
    return res.json({
      enabled: true,
      ready: body.ok !== false,
      max_bytes: STT_MAX_BYTES,
      max_seconds: STT_MAX_SECONDS,
      engine: body.engine,
      model: body.model,
      device: body.device,
    });
  } catch (err) {
    return res.json({
      enabled: true,
      ready: false,
      max_bytes: STT_MAX_BYTES,
      max_seconds: STT_MAX_SECONDS,
      error: err.message,
    });
  }
});

// ---- auth (Phase 2) ----
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // seconds, matches session TTL

// Login hardening (review finding): (a) always run bcrypt — comparing against a
// fixed dummy hash when the username is unknown closes the timing oracle that
// enumerates accounts; (b) per-username lockout: 5 failed attempts locks the
// account for 10 minutes (in-memory, like the GIF cache). Keyed by username,
// not IP, because tailscale serve fronts every connection from 127.0.0.1.
const DUMMY_HASH = bcrypt.hashSync(randomBytes(16).toString('hex'), 10);
const MAX_LOGIN_FAILS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;
const loginFails = new Map(); // username -> { count, lockedUntil }

function loginLocked(username) {
  const entry = loginFails.get(username);
  if (!entry) return false;
  if (entry.lockedUntil && entry.lockedUntil > Date.now()) return true;
  if (entry.lockedUntil && entry.lockedUntil <= Date.now()) loginFails.delete(username);
  return false;
}

function recordLoginFail(username) {
  const entry = loginFails.get(username) ?? { count: 0, lockedUntil: null };
  entry.count += 1;
  if (entry.count >= MAX_LOGIN_FAILS) {
    entry.lockedUntil = Date.now() + LOGIN_LOCK_MS;
    entry.count = 0;
  }
  loginFails.set(username, entry);
}

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body ?? {};
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'username and password required' });
  }
  if (loginLocked(username)) {
    return res.status(429).json({ error: 'too many failed attempts, try again later' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  const ok = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) {
    recordLoginFail(username);
    return res.status(401).json({ error: 'invalid credentials' });
  }
  loginFails.delete(username);
  const token = createSession(user.id);
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE}`
  );
  res.json({ user: toPublicUser(user) });
});

// Self-signup: tailnet-internal app, so open registration is fine. On success
// the user is logged straight in (same cookie as /api/login).
app.post('/api/register', async (req, res) => {
  const { username, password } = req.body ?? {};
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'username and password required' });
  }
  if (!/^[a-zA-Z0-9_-]{2,32}$/.test(username)) {
    return res.status(400).json({
      error: 'use 2–32 letters, numbers, _ or - (capitals count)',
    });
  }
  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: 'password must be at least 8 characters' });
  }
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) return res.status(400).json({ error: 'username already taken' });
  const hash = await bcrypt.hash(password, 10);
  const recoveryCode = generateRecoveryCode();
  const recoveryHash = await bcrypt.hash(normalizeRecoveryCode(recoveryCode), 10);
  const result = db
    .prepare(
      'INSERT INTO users (username, password_hash, avatar_url, recovery_code_hash) VALUES (?, ?, ?, ?)'
    )
    .run(username, hash, defaultAvatar(username), recoveryHash);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
  const token = createSession(user.id);
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE}`
  );
  res.json({ user: toPublicUser(user), recovery_code: recoveryCode });
});

// Self-service password reset using a one-time recovery code. Shares login
// rate-limiting and always runs bcrypt against DUMMY_HASH when absent so
// usernames / recovery-code presence can't be enumerated.
app.post('/api/reset-password', async (req, res) => {
  const { username, recovery_code, new_password } = req.body ?? {};
  if (
    typeof username !== 'string' ||
    typeof recovery_code !== 'string' ||
    typeof new_password !== 'string'
  ) {
    return res.status(400).json({ error: 'username, recovery_code, and new_password required' });
  }
  if (new_password.length < 8 || new_password.length > 128) {
    return res.status(400).json({ error: 'new password must be 8–128 characters' });
  }
  if (loginLocked(username)) {
    return res.status(429).json({ error: 'too many failed attempts, try again later' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  const normalized = normalizeRecoveryCode(recovery_code);
  const ok = await bcrypt.compare(normalized, user?.recovery_code_hash ?? DUMMY_HASH);
  if (!user || !user.recovery_code_hash || !ok) {
    recordLoginFail(username);
    return res.status(401).json({ error: 'invalid username or recovery code' });
  }
  loginFails.delete(username);
  const newHash = await bcrypt.hash(new_password, 10);
  // Atomically consume the one-time recovery code (prevents concurrent reuse)
  // and revoke all old HTTP + Socket.IO sessions.
  const upd = db
    .prepare('UPDATE users SET password_hash = ?, recovery_code_hash = NULL WHERE id = ? AND recovery_code_hash = ?')
    .run(newHash, user.id, user.recovery_code_hash);
  if (upd.changes === 0) {
    return res.status(401).json({ error: 'invalid username or recovery code' });
  }
  revokeUserSessions(user.id);
  disconnectUserSockets(user.id);
  const token = createSession(user.id);
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE}`
  );
  res.json({ user: toPublicUser(updated) });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) deleteSession(token);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

app.post('/api/me/password', requireAuth, async (req, res) => {
  const { current_password, new_password } = req.body ?? {};
  if (typeof current_password !== 'string' || typeof new_password !== 'string') {
    return res.status(400).json({ error: 'current_password and new_password required' });
  }
  if (new_password.length < 8 || new_password.length > 128) {
    return res.status(400).json({ error: 'new password must be 8–128 characters' });
  }
  const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  const ok = await bcrypt.compare(current_password, user.password_hash);
  if (!ok) return res.status(401).json({ error: 'current password incorrect' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
    await bcrypt.hash(new_password, 10),
    req.user.id
  );
  // Revoke every other session; this device's token stays valid.
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  revokeUserSessions(req.user.id, token);
  disconnectUserSockets(req.user.id, token);
  res.json({ ok: true });
});

// Generate or rotate the logged-in user's one-time recovery code (requires current password).
app.post('/api/me/recovery-code', requireAuth, async (req, res) => {
  const { current_password } = req.body ?? {};
  if (typeof current_password !== 'string' || !current_password) {
    return res.status(400).json({ error: 'current password required' });
  }
  const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  const ok = await bcrypt.compare(current_password, user.password_hash);
  if (!ok) return res.status(401).json({ error: 'current password incorrect' });
  const recoveryCode = generateRecoveryCode();
  const recoveryHash = await bcrypt.hash(normalizeRecoveryCode(recoveryCode), 10);
  db.prepare('UPDATE users SET recovery_code_hash = ? WHERE id = ?').run(recoveryHash, req.user.id);
  res.json({ recovery_code: recoveryCode, has_recovery_code: true });
});

// ---- admin user management (is_admin only) ----
app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const rows = db
    .prepare(
      'SELECT id, username, is_admin, (recovery_code_hash IS NOT NULL) AS has_recovery_code, created_at FROM users ORDER BY username COLLATE NOCASE'
    )
    .all();
  res.json({
    users: rows.map((u) => ({
      id: u.id,
      username: u.username,
      is_admin: !!u.is_admin,
      has_recovery_code: !!u.has_recovery_code,
      created_at: u.created_at,
    })),
  });
});

app.post('/api/admin/users/:id/reset-password', requireAuth, requireAdmin, async (req, res) => {
  const targetId = Number(req.params.id);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ error: 'invalid user id' });
  }
  const target = db.prepare('SELECT id, username FROM users WHERE id = ?').get(targetId);
  if (!target) return res.status(404).json({ error: 'user not found' });

  let tempPassword = req.body?.new_password;
  if (tempPassword === undefined || tempPassword === null || tempPassword === '') {
    tempPassword = generateTempPassword(16);
  } else if (typeof tempPassword !== 'string' || tempPassword.length < 8 || tempPassword.length > 128) {
    return res.status(400).json({ error: 'new password must be 8–128 characters' });
  }

  const hash = await bcrypt.hash(tempPassword, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, target.id);
  // Keep admin's current session if resetting self; revoke all sessions for everyone else.
  const keepToken = target.id === req.user.id ? parseCookies(req.headers.cookie)[SESSION_COOKIE] : null;
  revokeUserSessions(target.id, keepToken);
  disconnectUserSockets(target.id, keepToken);
  res.json({ ok: true, user: { id: target.id, username: target.username }, temp_password: tempPassword });
});

function disconnectUserSockets(userId, keepToken = null) {
  if (!io) return;
  for (const s of io.sockets.sockets.values()) {
    if (s.user?.id !== userId) continue;
    if (keepToken && parseCookies(s.handshake.headers.cookie)[SESSION_COOKIE] === keepToken) continue;
    s.disconnect(true);
  }
}

// ---- avatar upload (Phase 7) ----
// multer README: memoryStorage keeps the file in req.file.buffer; fileFilter
// whitelists the mimetype. sharp README: resize(...).jpeg(...).toBuffer().

const AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, AVATAR_TYPES.has(file.mimetype)),
});

app.post('/api/me/avatar', requireAuth, (req, res) => {
  avatarUpload.single('avatar')(req, res, async (err) => {
    // Multer errors (incl. LIMIT_FILE_SIZE) and rejected types both map to 400.
    if (err) return res.status(400).json({ error: 'avatar upload failed (max 5MB)' });
    if (!req.file) {
      return res.status(400).json({ error: 'avatar file required (jpeg/png/webp)' });
    }
    try {
      const buf = await sharp(req.file.buffer)
        .resize(256, 256, { fit: 'cover' })
        .jpeg({ quality: 85 })
        .toBuffer();
      const filename = `user-${req.user.id}.jpg`;
      fs.writeFileSync(path.join(AVATARS_DIR, filename), buf);
      db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(
        `/uploads/avatars/${filename}`,
        req.user.id
      );
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
      // Live avatar refresh for every connected client (message headers re-render
      // without a reload; the uploader's own client updates too via the echo).
      io.emit('avatar:update', {
        user_id: req.user.id,
        avatar_url: user.avatar_url,
      });
      res.json({ user: toPublicUser(user) });
    } catch (sharpErr) {
      console.warn('avatar:', sharpErr.message);
      res.status(400).json({ error: 'could not process image file' });
    }
  });
});

// ---- server STT proxy (Phase 6.5b) ----
// Client MediaRecorder → multipart field "audio" → sidecar /transcribe.
// Auth required; size-capped; sidecar is localhost-only.

const STT_AUDIO_TYPES = new Set([
  'audio/webm',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/mp3',
  'video/webm', // Chrome often labels MediaRecorder webm as video/webm
  'application/octet-stream',
]);

const sttUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: STT_MAX_BYTES },
  fileFilter: (req, file, cb) => {
    // Accept known audio types; also empty mimetype from some browsers.
    const ok =
      !file.mimetype ||
      STT_AUDIO_TYPES.has(file.mimetype) ||
      file.mimetype.startsWith('audio/');
    cb(null, ok);
  },
});

app.post('/api/stt', requireAuth, (req, res) => {
  if (!STT_ENABLED) {
    return res.status(503).json({
      error: 'server STT is disabled (set STT_ENABLED=1 and start stt/sidecar.py)',
      error_code: 'STT_DISABLED',
    });
  }
  sttUpload.single('audio')(req, res, async (err) => {
    if (err) {
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({
        error: tooBig
          ? `audio too large (max ${STT_MAX_BYTES} bytes)`
          : 'audio upload failed',
        error_code: tooBig ? 'PAYLOAD_TOO_LARGE' : 'INVALID_PARAMS',
      });
    }
    if (!req.file?.buffer?.length) {
      return res.status(400).json({
        error: 'audio file required (field name: audio)',
        error_code: 'INVALID_PARAMS',
      });
    }
    const lang =
      typeof req.body?.lang === 'string' && /^[a-z]{2}(-[A-Za-z]+)?$/.test(req.body.lang)
        ? req.body.lang
        : '';
    const filename = req.file.originalname || 'audio.webm';
    try {
      const r = await fetch(STT_SIDECAR_URL, {
        method: 'POST',
        headers: {
          'Content-Type': req.file.mimetype || 'application/octet-stream',
          'X-Filename': filename,
          ...(lang ? { 'X-Lang': lang } : {}),
        },
        body: req.file.buffer,
        signal: AbortSignal.timeout(120_000), // Whisper on CPU can be slow
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        return res.status(r.status === 413 ? 413 : 502).json({
          error: data.error || `sidecar HTTP ${r.status}`,
          error_code: data.error_code || 'STT_UPSTREAM',
        });
      }
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      res.json({
        text,
        engine: data.engine || 'faster-whisper',
        model: data.model,
        duration_ms: data.duration_ms,
      });
    } catch (proxyErr) {
      console.warn('stt proxy:', proxyErr.message);
      res.status(503).json({
        error:
          'STT sidecar unreachable — start stt/sidecar.py (see stt/README.md)',
        error_code: 'STT_UNAVAILABLE',
      });
    }
  });
});

// ---- servers & channels (Phase 3) ----
// Docs: Express 5 routing — https://expressjs.com/en/guide/routing.html

function parseId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

app.get('/api/servers', requireAuth, (req, res) => {
  res.json(listServersForUser(req.user.id));
});

app.post('/api/servers', requireAuth, (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'server name required' });
  if (name.length > 60) {
    return res.status(400).json({ error: 'server name must be at most 60 characters' });
  }
  res.json(createServer(name, req.user.id));
});

app.post('/api/servers/:id/members', requireAuth, (req, res) => {
  const serverId = parseId(req.params.id);
  const server = serverId === null ? undefined : getServer(serverId);
  if (!server) return res.status(404).json({ error: 'server not found' });
  if (server.kind === 'dm') {
    return res.status(400).json({ error: 'cannot add members to a DM' });
  }
  if (!isMember(serverId, req.user.id)) {
    return res.status(403).json({ error: 'you are not a member of this server' });
  }
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const user = username
    ? db.prepare('SELECT id, username, avatar_url FROM users WHERE username = ?').get(username)
    : undefined;
  if (!user) return res.status(404).json({ error: 'user not found' });
  if (isMember(serverId, user.id)) {
    return res.status(400).json({ error: 'user is already a member of this server' });
  }
  addMember(serverId, user.id);
  res.json(toPublicUser(user));
});

// Per-server display name (Discord-style nickname). Same membership gate as
// the channel routes: 404 unknown server, 403 non-member.
app.patch('/api/servers/:id/members/me', requireAuth, (req, res) => {
  const serverId = parseId(req.params.id);
  const server = serverId === null ? undefined : getServer(serverId);
  if (!server) return res.status(404).json({ error: 'server not found' });
  if (!isMember(serverId, req.user.id)) {
    return res.status(403).json({ error: 'you are not a member of this server' });
  }
  const raw = req.body?.display_name;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    return res.status(400).json({ error: 'display_name must be a string' });
  }
  const displayName = typeof raw === 'string' ? raw.trim() : '';
  if (displayName.length > 32) {
    return res.status(400).json({ error: 'display_name must be at most 32 characters' });
  }
  // Empty after trim clears the nickname (NULL -> messages show username).
  const value = setDisplayName(serverId, req.user.id, displayName || null);
  res.json({ display_name: value });
});

app.get('/api/servers/:id/channels', requireAuth, (req, res) => {
  const serverId = parseId(req.params.id);
  const server = serverId === null ? undefined : getServer(serverId);
  if (!server) return res.status(404).json({ error: 'server not found' });
  if (!isMember(serverId, req.user.id)) {
    return res.status(403).json({ error: 'you are not a member of this server' });
  }
  res.json(listChannels(serverId));
});

app.post('/api/servers/:id/channels', requireAuth, (req, res) => {
  const serverId = parseId(req.params.id);
  const server = serverId === null ? undefined : getServer(serverId);
  if (!server) return res.status(404).json({ error: 'server not found' });
  if (server.kind === 'dm') {
    return res.status(400).json({ error: 'cannot add channels to a DM' });
  }
  if (!isMember(serverId, req.user.id)) {
    return res.status(403).json({ error: 'you are not a member of this server' });
  }
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'channel name required' });
  if (name.length > 40) {
    return res.status(400).json({ error: 'channel name must be at most 40 characters' });
  }
  res.json(createChannel(serverId, name));
});

// Delete a group chat entirely — owner or admin. Channels, messages,
// and memberships cascade via FK ON DELETE CASCADE.
app.delete('/api/servers/:id', requireAuth, (req, res) => {
  const serverId = parseId(req.params.id);
  const server = serverId === null ? undefined : getServer(serverId);
  if (!server) return res.status(404).json({ error: 'server not found' });
  // No delete for DMs (MVP): one side deleting would destroy the peer's
  // history too. Revisit with a per-user hide if the group asks for it.
  if (server.kind === 'dm') {
    return res.status(400).json({ error: 'DMs cannot be deleted' });
  }
  if (server.owner_id !== req.user.id && !req.user.is_admin) {
    return res.status(403).json({ error: 'only the group owner or an admin can delete it' });
  }
  deleteServer(serverId);
  res.json({ ok: true });
});

// ---- 1:1 DMs (Issue #3) ----
// Same message pipeline as group channels: a DM is a server (kind='dm') with
// two members and one channel, so /api/channels/:id/messages and the socket
// room guards work unchanged.

app.get('/api/dms', requireAuth, (req, res) => {
  res.json(listDmsForUser(req.user.id));
});

app.post('/api/dms', requireAuth, (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const peer = username
    ? db.prepare('SELECT id, username, avatar_url FROM users WHERE username = ?').get(username)
    : undefined;
  if (!peer) return res.status(404).json({ error: 'user not found' });
  if (peer.id === req.user.id) {
    return res.status(400).json({ error: 'cannot open a DM with yourself' });
  }
  res.json(openDm(req.user.id, peer));
});

// ---- messages (Phase 4) ----
// Member-only: resolve channel -> server, then reuse isMember from Phase 3.
// Socket.IO rooms: `channel:<id>` (convention set in Phase 3).

// Resolves the channel and checks membership; sends the error response and
// returns null when access is denied. Shared by the message routes below.
function requireChannelMember(req, res) {
  const channelId = parseId(req.params.id);
  const channel = channelId === null ? undefined : getChannel(channelId);
  if (!channel) {
    res.status(404).json({ error: 'channel not found' });
    return null;
  }
  if (!isMember(channel.server_id, req.user.id)) {
    res.status(403).json({ error: 'you are not a member of this server' });
    return null;
  }
  return channel;
}

app.get('/api/channels/:id/messages', requireAuth, (req, res) => {
  const channel = requireChannelMember(req, res);
  if (!channel) return;
  let before = null;
  if (req.query.before !== undefined) {
    before = parseId(req.query.before);
    if (before === null) return res.status(400).json({ error: 'invalid before cursor' });
  }
  let limit = Number(req.query.limit ?? 50);
  if (!Number.isInteger(limit) || limit < 1) limit = 50;
  limit = Math.min(limit, 100);
  res.json(listMessages(channel.id, before, limit));
});

// Phase 6: GIF messages carry a client-supplied preview. Only the exact
// 'gif' shape is accepted and it is re-built from validated fields (never
// trusted verbatim); anything else falls through to normal unfurling.
function parseGifPreview(raw) {
  if (typeof raw !== 'object' || raw === null || raw.type !== 'gif') return null;
  const fullUrl = typeof raw.fullUrl === 'string' && /^https:\/\//.test(raw.fullUrl)
    ? raw.fullUrl
    : null;
  const giphyId = typeof raw.giphyId === 'string' ? raw.giphyId.slice(0, 64) : null;
  if (!fullUrl || !giphyId) return null;
  return JSON.stringify({ type: 'gif', giphyId, fullUrl });
}

app.post('/api/channels/:id/messages', requireAuth, (req, res) => {
  const channel = requireChannelMember(req, res);
  if (!channel) return;
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body) return res.status(400).json({ error: 'message body required' });
  if (body.length > 4000) {
    return res.status(400).json({ error: 'message body must be at most 4000 characters' });
  }
  // Reply-to (Issue #4): optional, must point at a live message in THIS channel.
  let replyToId = null;
  if (req.body?.reply_to_id !== undefined && req.body?.reply_to_id !== null) {
    replyToId = parseId(req.body.reply_to_id);
    const target = replyToId === null ? undefined : getMessage(replyToId);
    if (!target || target.channel_id !== channel.id || target.deleted_at !== null) {
      return res.status(400).json({ error: 'invalid reply_to_id' });
    }
  }
  const gifPreview = parseGifPreview(req.body?.preview_json);
  const message = createMessage(channel.id, req.user.id, body, gifPreview, replyToId);
  // Emit immediately with the full payload; Phase 5 unfurls links later via message:update.
  io.to(`channel:${channel.id}`).emit('message:new', message);
  res.json(message);
  // GIF messages already have their preview; the body is a Giphy CDN URL,
  // so unfurling it would only produce a worse generic card.
  if (gifPreview) return;
  // Fire-and-forget unfurl: response latency stays instant, but the DB update
  // still happens and the enriched message is broadcast as 'message:update'.
  unfurlBody(body)
    .then((previewJson) => {
      if (!previewJson) return; // no URLs, or every unfurl failed
      const updated = updateMessagePreview(message.id, previewJson);
      io.to(`channel:${channel.id}`).emit('message:update', updated);
    })
    .catch((err) => console.warn('unfurl:', err.message));
});

// ---- message actions: edit, soft-delete, pins (Issue #4) ----

// Resolves message -> channel and checks membership (same guard as the
// message routes). Sends the error and returns null when denied.
function requireMessageMember(req, res) {
  const messageId = parseId(req.params.id ?? req.params.messageId);
  const message = messageId === null ? undefined : getMessage(messageId);
  if (!message) {
    res.status(404).json({ error: 'message not found' });
    return null;
  }
  const channel = getChannel(message.channel_id);
  if (!channel || !isMember(channel.server_id, req.user.id)) {
    res.status(403).json({ error: 'you are not a member of this server' });
    return null;
  }
  return { message, channel };
}

// Edit own message. Re-unfurls the new body (same fire-and-forget as POST);
// the client re-renders from the 'message:update' broadcast.
app.patch('/api/messages/:id', requireAuth, (req, res) => {
  const ctx = requireMessageMember(req, res);
  if (!ctx) return;
  const { message, channel } = ctx;
  if (message.user_id !== req.user.id) {
    return res.status(403).json({ error: 'you can only edit your own messages' });
  }
  if (message.deleted_at !== null) {
    return res.status(404).json({ error: 'message not found' });
  }
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body) return res.status(400).json({ error: 'message body required' });
  if (body.length > 4000) {
    return res.status(400).json({ error: 'message body must be at most 4000 characters' });
  }
  const updated = editMessage(message.id, body);
  if (!updated) return res.status(404).json({ error: 'message not found' });
  io.to(`channel:${channel.id}`).emit('message:update', updated);
  res.json(updated);
  // New body, new links: drop the old preview and unfurl again (GIF previews
  // are client-supplied; an edit turns the message back into a plain one).
  updateMessagePreview(message.id, null);
  unfurlBody(body)
    .then((previewJson) => {
      if (!previewJson) return;
      const enriched = updateMessagePreview(message.id, previewJson);
      io.to(`channel:${channel.id}`).emit('message:update', enriched);
    })
    .catch((err) => console.warn('unfurl:', err.message));
});

// Soft-delete: the author, or an admin (moderation). Tombstone broadcasts so
// every client swaps the row to "message deleted" without a reload.
app.delete('/api/messages/:id', requireAuth, (req, res) => {
  const ctx = requireMessageMember(req, res);
  if (!ctx) return;
  const { message, channel } = ctx;
  if (message.user_id !== req.user.id && !req.user.is_admin) {
    return res.status(403).json({ error: 'you can only delete your own messages' });
  }
  if (message.deleted_at !== null) {
    return res.status(404).json({ error: 'message not found' });
  }
  const tombstone = softDeleteMessage(message.id);
  io.to(`channel:${channel.id}`).emit('message:update', tombstone);
  res.json(tombstone);
});

// Pins: any member may pin/unpin (friend group, no mod hierarchy). Cap keeps
// the panel usable; pinned tombstones drop out of the list automatically.
app.get('/api/channels/:id/pins', requireAuth, (req, res) => {
  const channel = requireChannelMember(req, res);
  if (!channel) return;
  res.json(listPins(channel.id));
});

app.post('/api/channels/:id/pins', requireAuth, (req, res) => {
  const channel = requireChannelMember(req, res);
  if (!channel) return;
  const messageId = parseId(req.body?.message_id);
  const message = messageId === null ? undefined : getMessage(messageId);
  if (!message || message.channel_id !== channel.id || message.deleted_at !== null) {
    return res.status(400).json({ error: 'invalid message_id' });
  }
  if (message.pinned_at !== null) return res.json(setPinned(message.id, true));
  if (countPins(channel.id) >= PIN_CAP) {
    return res.status(400).json({ error: `pin limit reached (${PIN_CAP} per channel)` });
  }
  const updated = setPinned(message.id, true);
  io.to(`channel:${channel.id}`).emit('message:update', updated);
  res.json(updated);
});

app.delete('/api/channels/:id/pins/:messageId', requireAuth, (req, res) => {
  const channel = requireChannelMember(req, res);
  if (!channel) return;
  const ctx = requireMessageMember(req, res);
  if (!ctx) return;
  if (ctx.message.channel_id !== channel.id) {
    return res.status(400).json({ error: 'message is not in this channel' });
  }
  const updated = setPinned(ctx.message.id, false);
  io.to(`channel:${channel.id}`).emit('message:update', updated);
  res.json(updated);
});

// ---- GIF search (Phase 6) ----
// Thin route over src/giphy.js; the API key stays in the server env.

app.get('/api/gif/search', requireAuth, async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!q || q.length > 100) {
    return res.status(400).json({ error: 'q is required (max 100 chars)' });
  }
  if (!process.env.GIPHY_API_KEY) {
    return res.status(503).json({ error: 'GIPHY_API_KEY not configured' });
  }
  try {
    res.json({ results: await searchGifs(q) });
  } catch (err) {
    console.warn('giphy:', err.message);
    res.status(502).json({ error: 'giphy upstream error' });
  }
});

const httpServer = createHttpServer(app);
const io = new Server(httpServer);

// Admins come only from ADMIN_USERNAMES (comma-separated usernames).
// Applied idempotently at boot to accounts that already exist. With the
// variable unset or empty, nobody is promoted and no admin is created.
const ADMIN_USERNAMES = (process.env.ADMIN_USERNAMES ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (ADMIN_USERNAMES.length > 0) {
  const placeholders = ADMIN_USERNAMES.map(() => '?').join(',');
  db.prepare(`UPDATE users SET is_admin = 1 WHERE username IN (${placeholders})`).run(
    ...ADMIN_USERNAMES
  );
}

// Socket.IO auth: same middleware contract as Express, cookies from the
// handshake request. Same-origin client, so the session cookie flows.
io.use((socket, next) => {
  const user = userFromRequest(socket.request);
  if (!user) return next(new Error('unauthorized'));
  socket.user = user;
  next();
});

// ---- dictate fanout throttle (Issue #7) ----
// One dictate event re-broadcasts to every member of the room, so an uncapped
// client can amplify bandwidth/CPU by flooding interim captions. Fixed
// per-socket window; a real Web Speech client peaks at ~5-6 events/sec.
const DICTATE_WINDOW_MS = 1_000;
const DICTATE_MAX_PER_WINDOW = 10;

// ---- presence + typing (Issue #5) ----
// Single process, in-memory. A user is "online" with >=1 live socket, "idle"
// after IDLE_MS without any socket event, "offline" when the last socket
// drops (last_seen_at persisted). Privacy: presence is only shared with
// users who share at least one server (guild or DM) — never globally.
const IDLE_MS = 10 * 60 * 1000;
const TYPING_MIN_INTERVAL_MS = 2_000; // server-side throttle per user+channel
const presence = new Map(); // userId -> { sockets: Set<id>, lastActivity, idle }

// Users sharing at least one server with userId (the only presence audience).
function relatedUserIds(userId) {
  return db
    .prepare(
      `SELECT DISTINCT sm2.user_id AS id
       FROM server_members sm1
       JOIN server_members sm2 ON sm2.server_id = sm1.server_id
       WHERE sm1.user_id = ?`
    )
    .all(userId)
    .map((r) => r.id);
}

function presenceStatus(userId) {
  const p = presence.get(userId);
  if (!p || p.sockets.size === 0) return 'offline';
  return p.idle ? 'idle' : 'online';
}

function broadcastPresence(userId) {
  const status = presenceStatus(userId);
  const lastSeen =
    status === 'offline'
      ? (db.prepare('SELECT last_seen_at FROM users WHERE id = ?').get(userId)?.last_seen_at ??
        null)
      : null;
  for (const rid of relatedUserIds(userId)) {
    io.to(`user:${rid}`).emit('presence:update', {
      user_id: userId,
      status,
      last_seen_at: lastSeen,
    });
  }
}

// Idle sweep: marks quiet users idle; activity flips them back (socket.use).
setInterval(() => {
  const now = Date.now();
  for (const [userId, p] of presence) {
    if (p.sockets.size > 0 && !p.idle && now - p.lastActivity > IDLE_MS) {
      p.idle = true;
      broadcastPresence(userId);
    }
  }
}, 60_000).unref();

io.on('connection', (socket) => {
  let dictateWindowStart = 0;
  let dictateCount = 0;
  const typingSentAt = new Map(); // channelId -> last accepted typing tick (Issue #5)

  // Presence: per-user room for targeted updates, socket set for online/offline.
  const userId = socket.user.id;
  socket.join(`user:${userId}`);
  let p = presence.get(userId);
  const wasOffline = !p || p.sockets.size === 0;
  if (!p) {
    p = { sockets: new Set(), lastActivity: Date.now(), idle: false };
    presence.set(userId, p);
  }
  p.sockets.add(socket.id);
  p.lastActivity = Date.now();
  if (p.idle) p.idle = false;
  if (wasOffline) broadcastPresence(userId);
  // Snapshot for the fresh client: statuses of everyone it may see.
  const snapshot = {};
  for (const rid of relatedUserIds(userId)) {
    if (rid === userId) continue;
    const status = presenceStatus(rid);
    if (status !== 'offline') snapshot[rid] = status;
  }
  socket.emit('presence:state', snapshot);

  // Any packet counts as activity (idle -> online flip).
  socket.use((_packet, next) => {
    p.lastActivity = Date.now();
    if (p.idle) {
      p.idle = false;
      broadcastPresence(userId);
    }
    next();
  });

  socket.on('disconnect', () => {
    p.sockets.delete(socket.id);
    if (p.sockets.size === 0) {
      db.prepare('UPDATE users SET last_seen_at = unixepoch() WHERE id = ?').run(userId);
      broadcastPresence(userId);
    }
  });

  // Typing indicator: member-only, throttled; clients auto-expire the line.
  socket.on('typing', (rawId) => {
    const channelId = parseId(rawId);
    const channel = channelId === null ? undefined : getChannel(channelId);
    if (!channel || !isMember(channel.server_id, userId)) return;
    const now = Date.now();
    if (now - (typingSentAt.get(channelId) ?? 0) < TYPING_MIN_INTERVAL_MS) return;
    typingSentAt.set(channelId, now);
    const sm = db
      .prepare('SELECT display_name FROM server_members WHERE server_id = ? AND user_id = ?')
      .get(channel.server_id, userId);
    socket.to(`channel:${channelId}`).emit('typing:update', {
      channel_id: channelId,
      user: {
        id: userId,
        username: socket.user.username,
        display_name: sm?.display_name ?? null,
      },
    });
  });

  socket.on('join', (rawId) => {
    const channelId = parseId(rawId);
    const channel = channelId === null ? undefined : getChannel(channelId);
    if (!channel || !isMember(channel.server_id, socket.user.id)) {
      socket.emit('error', 'cannot join channel');
      return;
    }
    socket.join(`channel:${channelId}`);
  });

  socket.on('leave', (rawId) => {
    const channelId = parseId(rawId);
    if (channelId === null) return;
    socket.leave(`channel:${channelId}`);
  });

  // Live dictation captions: the speaker streams interim text as it is
  // recognized; every member of the channel sees it in their PiP window.
  // Final captions become real messages via the normal POST endpoint.
  socket.on('dictate', (payload) => {
    // Throttle (Issue #7): excess caption ticks are dropped. Captions are
    // best-effort — real messages always arrive via message:new over REST.
    const now = Date.now();
    if (now - dictateWindowStart >= DICTATE_WINDOW_MS) {
      dictateWindowStart = now;
      dictateCount = 0;
    }
    if (++dictateCount > DICTATE_MAX_PER_WINDOW) return;
    const channelId = parseId(payload?.channel_id);
    const channel = channelId === null ? undefined : getChannel(channelId);
    if (!channel || !isMember(channel.server_id, socket.user.id)) return;
    const text = typeof payload?.text === 'string' ? payload.text.slice(0, 2000) : '';
    const final = payload?.final === true;
    if (!text && !final) return;
    // display_name is per-server: resolve it for THIS channel's server.
    const sm = db
      .prepare('SELECT display_name FROM server_members WHERE server_id = ? AND user_id = ?')
      .get(channel.server_id, socket.user.id);
    io.to(`channel:${channelId}`).emit('dictate:update', {
      channel_id: channelId,
      user: {
        id: socket.user.id,
        username: socket.user.username,
        display_name: sm?.display_name ?? null,
      },
      text,
      final,
      session: typeof payload?.session === 'string' ? payload.session.slice(0, 40) : null,
    });
  });
});

httpServer.listen(PORT, HOST, () => {
  console.log(`barkbarkbark listening on http://${HOST}:${PORT}`);
});
