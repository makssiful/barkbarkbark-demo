// Session auth — opaque random tokens in sqlite, HttpOnly cookie.
// ponytail: the token is 32 random bytes verified against the sessions table,
// so HMAC-signing the cookie (plan's original idea) adds nothing — no claims
// live in the cookie. Add signing only if the cookie ever carries claims.
import { randomBytes } from 'node:crypto';
import { db } from './db.js';

export const SESSION_COOKIE = 'bark_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 unambiguous chars (5 bits/char)
const TEMP_PW_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// CC0 style, zero attribution; see https://www.dicebear.com/licenses/
const AVATAR_STYLE = 'shapes';

// Default avatar for new accounts — shared by seed.js and /api/register.
export function defaultAvatar(username) {
  return `https://api.dicebear.com/10.x/${AVATAR_STYLE}/svg?seed=${encodeURIComponent(username)}`;
}

// 16 chars from a 32-char unambiguous alphabet (80 bits entropy), formatted XXXX-XXXX-XXXX-XXXX.
export function generateRecoveryCode() {
  const bytes = randomBytes(16);
  let raw = '';
  for (let i = 0; i < 16; i += 1) {
    raw += RECOVERY_ALPHABET[bytes[i] & 31];
  }
  return raw.match(/.{1,4}/g).join('-');
}

export function normalizeRecoveryCode(code = '') {
  return String(code).replace(/[\s-]+/g, '').toUpperCase();
}

export function generateTempPassword(length = 16) {
  // Rejection sampling avoids modulo bias across the 57-char alphabet.
  const limit = 256 - (256 % TEMP_PW_ALPHABET.length);
  let out = '';
  while (out.length < length) {
    for (const b of randomBytes(length)) {
      if (b < limit) {
        out += TEMP_PW_ALPHABET[b % TEMP_PW_ALPHABET.length];
        if (out.length === length) break;
      }
    }
  }
  return out;
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    let value;
    try {
      value = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      // Malformed escape (%zz, trailing %) — keep the raw value. Without this,
      // a hostile cookie crashes the server: URIError propagates out of the
      // Socket.IO auth middleware and kills the process (P1, fixed).
      value = part.slice(eq + 1).trim();
    }
    out[part.slice(0, eq).trim()] = value;
  }
  return out;
}

export function createSession(userId) {
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    userId,
    Date.now() + SESSION_TTL_MS
  );
  return token;
}

export function deleteSession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

export function revokeUserSessions(userId, keepToken = null) {
  if (keepToken) {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(userId, keepToken);
  } else {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }
}

export function toPublicUser(u) {
  return {
    id: u.id,
    username: u.username,
    avatar_url: u.avatar_url,
    is_admin: !!u.is_admin,
    has_recovery_code: !!u.has_recovery_code || !!u.recovery_code_hash,
  };
}

export function userFromRequest(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const session = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!session) return null;
  if (session.expires_at < Date.now()) {
    deleteSession(token);
    return null;
  }
  const row = db
    .prepare(
      'SELECT id, username, avatar_url, is_admin, (recovery_code_hash IS NOT NULL) AS has_recovery_code FROM users WHERE id = ?'
    )
    .get(session.user_id);
  return row ? toPublicUser(row) : null;
}

export function requireAuth(req, res, next) {
  const user = userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'not logged in' });
  req.user = user;
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user?.is_admin) return res.status(403).json({ error: 'admin only' });
  next();
}
