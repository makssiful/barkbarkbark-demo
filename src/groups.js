// Server / channel / membership data access (Phase 3).
// isMember() is the shared member-only check for server access — used by the
// channel routes now and by messages in Phase 4.
// Docs: node:sqlite run/get/all — https://nodejs.org/api/sqlite.html
import { db } from './db.js';

const SERVER_WITH_OWNER = `
  SELECT s.id, s.name, s.owner_id, s.kind, u.username AS owner_username, s.created_at
  FROM servers s
  JOIN users u ON u.id = s.owner_id
`;

export function isMember(serverId, userId) {
  return (
    db
      .prepare('SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?')
      .get(serverId, userId) !== undefined
  );
}

export function getServer(serverId) {
  return db.prepare(`${SERVER_WITH_OWNER} WHERE s.id = ?`).get(serverId);
}

export function listServersForUser(userId) {
  // Group chats only — DMs (kind='dm') are listed via listDmsForUser.
  return db
    .prepare(
      `SELECT s.id, s.name, s.owner_id, u.username AS owner_username, s.created_at,
              sm.display_name
       FROM servers s
       JOIN users u ON u.id = s.owner_id
       JOIN server_members sm ON sm.server_id = s.id
       WHERE sm.user_id = ? AND s.kind = 'guild'
       ORDER BY s.id`
    )
    .all(userId);
}

// displayName null clears the nickname (messages fall back to username).
export function setDisplayName(serverId, userId, displayName) {
  db.prepare(
    'UPDATE server_members SET display_name = ? WHERE server_id = ? AND user_id = ?'
  ).run(displayName, serverId, userId);
  return displayName;
}

export function createServer(name, ownerId) {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO servers (name, owner_id) VALUES (?, ?)')
    .run(name, ownerId);
  db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'owner')").run(
    lastInsertRowid,
    ownerId
  );
  // Starter channel so a new group can be typed in immediately.
  createChannel(lastInsertRowid, 'chat');
  return getServer(lastInsertRowid);
}

export function addMember(serverId, userId) {
  db.prepare("INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'member')").run(
    serverId,
    userId
  );
}

export function getChannel(channelId) {
  return db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
}

export function createChannel(serverId, name) {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO channels (server_id, name) VALUES (?, ?)')
    .run(serverId, name);
  return db.prepare('SELECT * FROM channels WHERE id = ?').get(lastInsertRowid);
}

// Cascade delete: channels/messages/memberships go via ON DELETE CASCADE.
export function deleteServer(serverId) {
  db.prepare('DELETE FROM servers WHERE id = ?').run(serverId);
}

export function listChannels(serverId) {
  return db.prepare('SELECT * FROM channels WHERE server_id = ? ORDER BY id').all(serverId);
}

// ---- 1:1 DMs (Issue #3) ----
// A DM reuses the whole pipeline: a server (kind='dm') with exactly two
// members and one channel. Membership checks (isMember) therefore cover DMs
// for free — a third user fails every REST and socket guard.

function dmPairKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

// Open-or-create: returns the existing DM for the pair when there is one
// (dedupe via the dm_pair_key unique index), otherwise creates server +
// memberships + the single 'dm' channel in one go.
export function openDm(userId, peer) {
  const key = dmPairKey(userId, peer.id);
  const existing = db
    .prepare("SELECT id FROM servers WHERE kind = 'dm' AND dm_pair_key = ?")
    .get(key);
  let serverId;
  if (existing) {
    serverId = existing.id;
  } else {
    const { lastInsertRowid } = db
      .prepare("INSERT INTO servers (name, owner_id, kind, dm_pair_key) VALUES ('dm', ?, 'dm', ?)")
      .run(userId, key);
    serverId = lastInsertRowid;
    const addMemberStmt = db.prepare(
      "INSERT INTO server_members (server_id, user_id, role) VALUES (?, ?, 'member')"
    );
    addMemberStmt.run(serverId, userId);
    addMemberStmt.run(serverId, peer.id);
    createChannel(serverId, 'dm');
  }
  const channel = db
    .prepare('SELECT id FROM channels WHERE server_id = ? ORDER BY id LIMIT 1')
    .get(serverId);
  return {
    server_id: serverId,
    channel_id: channel.id,
    peer: { id: peer.id, username: peer.username, avatar_url: peer.avatar_url },
  };
}

// DM list for the sidebar: peer + last message, most recent first. The peer
// join relies on a DM having exactly two members (self-DMs are rejected at
// the route, so the 'other member' is always the peer).
export function listDmsForUser(userId) {
  return db
    .prepare(
      `SELECT s.id AS server_id, ch.id AS channel_id,
              pu.id AS peer_id, pu.username AS peer_username, pu.avatar_url AS peer_avatar_url,
              m.body AS last_body, m.created_at AS last_at, mu.username AS last_username
       FROM servers s
       JOIN server_members me ON me.server_id = s.id AND me.user_id = ?
       JOIN channels ch ON ch.server_id = s.id
       JOIN server_members pm ON pm.server_id = s.id AND pm.user_id != ?
       JOIN users pu ON pu.id = pm.user_id
       LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE channel_id = ch.id)
       LEFT JOIN users mu ON mu.id = m.user_id
       WHERE s.kind = 'dm'
       ORDER BY COALESCE(m.created_at, s.created_at) DESC`
    )
    .all(userId, userId);
}
