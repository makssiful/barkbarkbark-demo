// barkbarkbark storage — node:sqlite (built-in; Stability 1.2 RC on Node 24 LTS).
// Docs: https://nodejs.org/api/sqlite.html
// Schema is fixed in Phase 1; future phases add rows, not new tables, unless the plan says so.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const DB_PATH = process.env.DB_PATH ?? 'data/bark.db';

mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    avatar_url    TEXT,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS servers (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    owner_id   INTEGER NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS server_members (
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role      TEXT NOT NULL DEFAULT 'member',
    PRIMARY KEY (server_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS channels (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id  INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id   INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body         TEXT NOT NULL,
    preview_json TEXT,
    created_at   INTEGER NOT NULL DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS reactions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji      TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id, emoji)
  );
`);

// Per-server display names (nicknames). Added after Phase 1's fixed schema, so
// existing DBs upgrade in place via ALTER TABLE. node:sqlite throws
// ('duplicate column name') when the column already exists — swallowing the
// error keeps this migration idempotent.
try {
  db.exec('ALTER TABLE server_members ADD COLUMN display_name TEXT');
} catch {}

// Migration: admin flag on users. Default is not admin; boot promotes only
// usernames listed in ADMIN_USERNAMES (see src/server.js).
try {
  db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
} catch {
  // column already exists — node:sqlite throws when the ALTER fails
}

// Migrations: 1:1 DMs (Issue #3). A DM is a server row with kind='dm' and a
// dm_pair_key ('<lowerUserId>:<higherUserId>') so the same pair can only ever
// have one DM. Existing rows default to kind='guild'. The partial unique
// index ignores guilds (their dm_pair_key stays NULL).
try {
  db.exec("ALTER TABLE servers ADD COLUMN kind TEXT NOT NULL DEFAULT 'guild'");
} catch {
  // column already exists
}
try {
  db.exec('ALTER TABLE servers ADD COLUMN dm_pair_key TEXT');
} catch {
  // column already exists
}
db.exec(
  'CREATE UNIQUE INDEX IF NOT EXISTS servers_dm_pair_key ON servers(dm_pair_key) WHERE dm_pair_key IS NOT NULL'
);

// Migrations: message actions (Issue #4) — reply-to, edit, soft-delete, pins.
// All nullable; existing rows are plain messages.
for (const col of [
  'reply_to_id INTEGER REFERENCES messages(id) ON DELETE SET NULL',
  'edited_at INTEGER',
  'deleted_at INTEGER',
  'pinned_at INTEGER',
]) {
  try {
    db.exec(`ALTER TABLE messages ADD COLUMN ${col}`);
  } catch {
    // column already exists
  }
}

// Migration: presence (Issue #5) — set when the user's last socket drops.
try {
  db.exec('ALTER TABLE users ADD COLUMN last_seen_at INTEGER');
} catch {
  // column already exists
}

// Migration: one-time self-service password recovery code (bcrypt hash).
try {
  db.exec('ALTER TABLE users ADD COLUMN recovery_code_hash TEXT');
} catch {
  // column already exists
}

export function listTables() {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all()
    .map((r) => r.name);
}
