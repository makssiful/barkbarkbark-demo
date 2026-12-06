// npm run seed -- <username> <password> [<username2> <password2> ...]
// Creates users if missing (idempotent). Default avatar from dicebear.
// Usage: internal tool — accounts can also self-register via /api/register.
import bcrypt from 'bcryptjs';
import { db } from './db.js';
import { defaultAvatar } from './auth.js';

async function createUser(username, password) {
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) {
    console.log(`skip ${username}: already exists`);
    return;
  }
  const hash = await bcrypt.hash(password, 10);
  db.prepare('INSERT INTO users (username, password_hash, avatar_url) VALUES (?, ?, ?)').run(
    username,
    hash,
    defaultAvatar(username)
  );
  console.log(`created ${username}`);
}

const args = process.argv.slice(2);
if (args.length === 0 || args.length % 2 !== 0) {
  console.error('usage: npm run seed -- <username> <password> [<username2> <password2> ...]');
  process.exit(1);
}
for (let i = 0; i < args.length; i += 2) {
  await createUser(args[i], args[i + 1]);
}
