// Session auth — opaque random tokens in sqlite, HttpOnly cookie.
// ponytail: the token is 32 random bytes verified against the sessions table,
// so HMAC-signing the cookie (plan's original idea) adds nothing — no claims
// live in the cookie. Add signing only if the cookie ever carries claims.
import { randomBytes } from 'node:crypto';
import { db } from './db.js';

export const SESSION_COOKIE = 'bark_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// CC0 style, zero attribution; see https://www.dicebear.com/licenses/
const AVATAR_STYLE = 'shapes';

// Default avatar for new accounts — shared by seed.js and /api/register.
export function defaultAvatar(username) {
  return `https://api.dicebear.com/10.x/${AVATAR_STYLE}/svg?seed=${encodeURIComponent(username)}`;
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

export function toPublicUser(u) {
  return { id: u.id, username: u.username, avatar_url: u.avatar_url, is_admin: !!u.is_admin };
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
  return db
    .prepare('SELECT id, username, avatar_url, is_admin FROM users WHERE id = ?')
    .get(session.user_id);
}

export function requireAuth(req, res, next) {
  const user = userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'not logged in' });
  req.user = user;
  next();
}
