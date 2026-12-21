// npm run reset-password -- <username> [new_password]
// Resets a user's password in bark.db and revokes all of their active sessions.
// Reads password from process.env.NEW_PASSWORD, argv[3], or an interactive masked TTY prompt.
import readline from 'node:readline';
import bcrypt from 'bcryptjs';
import { db } from './db.js';
import { revokeUserSessions } from './auth.js';

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const origWrite = rl._writeToOutput.bind(rl);
    let muted = false;
    rl._writeToOutput = (str) => {
      if (muted) {
        if (str.includes('\n') || str.includes('\r')) origWrite('\n');
      } else {
        origWrite(str);
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
    muted = true;
    rl.on('SIGINT', () => {
      rl.close();
      reject(new Error('cancelled'));
    });
  });
}

const username = process.argv[2];
if (!username) {
  console.error('usage: npm run reset-password -- <username> [new_password]');
  process.exit(1);
}

const user = db.prepare('SELECT id, username FROM users WHERE username = ?').get(username);
if (!user) {
  console.error(`user not found: ${username}`);
  process.exit(1);
}

let newPassword = process.env.NEW_PASSWORD || process.argv[3];
if (!newPassword) {
  if (!process.stdin.isTTY) {
    console.error('no password supplied (pass argv[3] or NEW_PASSWORD env var)');
    process.exit(1);
  }
  newPassword = await promptHidden(`New password for ${user.username}: `);
  const confirm = await promptHidden('Confirm new password: ');
  if (newPassword !== confirm) {
    console.error('passwords do not match');
    process.exit(1);
  }
}

if (newPassword.length < 8 || newPassword.length > 128) {
  console.error('password must be 8–128 characters');
  process.exit(1);
}

const hash = await bcrypt.hash(newPassword, 10);
db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
revokeUserSessions(user.id);
console.log(`password reset for ${user.username} (all existing sessions revoked)`);
