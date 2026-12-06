// Messages data access (Phase 4).
// messagePayload() is the single shape served by the REST routes and emitted
// over Socket.IO ('message:new'); Phase 5 reuses it for 'message:update'.
// Docs: node:sqlite run/get/all — https://nodejs.org/api/sqlite.html
import { db } from './db.js';

// sm joins the author's membership in THIS channel's server, so display_name
// is the per-server nickname; null means "fall back to username".
// rm/ru resolve the replied-to message (Issue #4) — a compact quote stub,
// never the full payload.
const MESSAGE_WITH_USER = `
  SELECT m.id, m.channel_id, m.user_id, m.body, m.preview_json, m.created_at,
         m.reply_to_id, m.edited_at, m.deleted_at, m.pinned_at,
         u.username, u.avatar_url, sm.display_name,
         rm.body AS reply_body, rm.deleted_at AS reply_deleted_at,
         ru.username AS reply_username
  FROM messages m
  JOIN users u ON u.id = m.user_id
  JOIN channels ch ON ch.id = m.channel_id
  JOIN server_members sm ON sm.server_id = ch.server_id AND sm.user_id = m.user_id
  LEFT JOIN messages rm ON rm.id = m.reply_to_id
  LEFT JOIN users ru ON ru.id = rm.user_id
`;

export function messagePayload(row) {
  const deleted = row.deleted_at != null;
  return {
    id: row.id,
    channel_id: row.channel_id,
    // Soft-delete (Issue #4): the row stays so replies keep their context,
    // but the content never leaves the server again.
    body: deleted ? '' : row.body,
    preview_json: deleted ? null : row.preview_json,
    created_at: row.created_at,
    edited_at: row.edited_at ?? null,
    deleted_at: row.deleted_at ?? null,
    pinned_at: row.pinned_at ?? null,
    reply_to: row.reply_to_id
      ? {
          id: row.reply_to_id,
          username: row.reply_username ?? null,
          deleted: row.reply_deleted_at != null,
          snippet: row.reply_deleted_at != null ? '' : (row.reply_body ?? '').slice(0, 120),
        }
      : null,
    user: {
      id: row.user_id,
      username: row.username,
      avatar_url: row.avatar_url,
      display_name: row.display_name ?? null,
    },
  };
}

// Cursor pagination by message id: newest-first page, reversed to ascending.
export function listMessages(channelId, before, limit) {
  const rows = before === null
    ? db
        .prepare(`${MESSAGE_WITH_USER} WHERE m.channel_id = ? ORDER BY m.id DESC LIMIT ?`)
        .all(channelId, limit)
    : db
        .prepare(
          `${MESSAGE_WITH_USER} WHERE m.channel_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`
        )
        .all(channelId, before, limit);
  return rows.reverse().map(messagePayload);
}

// previewJson (Phase 6 GIFs) is a pre-built JSON string stored at insert
// time; Phase 5 unfurling still fills it in later for plain messages.
// replyToId (Issue #4) is validated by the route (same channel, not deleted).
export function createMessage(channelId, userId, body, previewJson = null, replyToId = null) {
  const { lastInsertRowid } = db
    .prepare(
      'INSERT INTO messages (channel_id, user_id, body, preview_json, reply_to_id) VALUES (?, ?, ?, ?, ?)'
    )
    .run(channelId, userId, body, previewJson, replyToId);
  return messagePayload(db.prepare(`${MESSAGE_WITH_USER} WHERE m.id = ?`).get(lastInsertRowid));
}

// Phase 5: store the unfurled preview (JSON string) and return the updated
// full payload for the 'message:update' broadcast.
export function updateMessagePreview(id, previewJson) {
  db.prepare('UPDATE messages SET preview_json = ? WHERE id = ?').run(previewJson, id);
  return messagePayload(db.prepare(`${MESSAGE_WITH_USER} WHERE m.id = ?`).get(id));
}

// ---- message actions (Issue #4) ----

// Raw row for route-level checks (channel resolution, ownership, tombstone).
export function getMessage(id) {
  return db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
}

function payloadById(id) {
  return messagePayload(db.prepare(`${MESSAGE_WITH_USER} WHERE m.id = ?`).get(id));
}

// Edit: author-only is enforced by the route; the WHERE guards against
// editing a tombstone. Returns the updated payload, or null when the row
// was already deleted.
export function editMessage(id, body) {
  const { changes } = db
    .prepare(
      'UPDATE messages SET body = ?, edited_at = unixepoch() WHERE id = ? AND deleted_at IS NULL'
    )
    .run(body, id);
  return changes === 0 ? null : payloadById(id);
}

// Soft-delete: tombstone only (deleted_at set). Content is scrubbed from
// payloads by messagePayload(); the row stays for reply context.
export function softDeleteMessage(id) {
  db.prepare('UPDATE messages SET deleted_at = unixepoch() WHERE id = ? AND deleted_at IS NULL').run(
    id
  );
  return payloadById(id);
}

export const PIN_CAP = 50; // per channel — friend-group scale, keeps the pins panel readable

export function countPins(channelId) {
  return db
    .prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL')
    .get(channelId).n;
}

export function setPinned(id, pinned) {
  db.prepare('UPDATE messages SET pinned_at = ? WHERE id = ?').run(
    pinned ? Math.floor(Date.now() / 1000) : null,
    id
  );
  return payloadById(id);
}

export function listPins(channelId) {
  return db
    .prepare(
      `${MESSAGE_WITH_USER} WHERE m.channel_id = ? AND m.pinned_at IS NOT NULL AND m.deleted_at IS NULL ORDER BY m.pinned_at DESC`
    )
    .all(channelId)
    .map(messagePayload);
}
