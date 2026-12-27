import { randomBytes } from 'node:crypto';
import { db } from './db.js';
import { hashPassword } from './lib.js';

const pass = process.env.ADMIN_PASSWORD || randomBytes(9).toString('base64url');
const u = db.prepare('SELECT id, username FROM users ORDER BY id LIMIT 1').get();
db.prepare('UPDATE users SET pass = ? WHERE id = ?').run(hashPassword(pass), u.id);
db.prepare('DELETE FROM sessions').run();
console.log(`Login: ${u.username} / ${pass}`);
