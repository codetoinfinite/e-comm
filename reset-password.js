import { randomBytes } from 'node:crypto';
import { batch, get } from './db.js';
import { hashPassword } from './lib.js';

const pass = process.env.ADMIN_PASSWORD || randomBytes(9).toString('base64url');
const u = await get('SELECT id, username FROM users ORDER BY id LIMIT 1');
await batch([['UPDATE users SET pass = ? WHERE id = ?', [hashPassword(pass), u.id]], ['DELETE FROM sessions']]);
console.log(`Login: ${u.username} / ${pass}`);
