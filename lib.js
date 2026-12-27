import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';

export const sha = s => createHash('sha256').update(s).digest('hex');
export const token = () => randomBytes(24).toString('base64url');

export function hashPassword(pw) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(pw, salt, 64).toString('hex')}`;
}
export function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(scryptSync(pw, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}

export class Invalid extends Error {}

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', trailingZeroDisplay: 'stripIfInteger' });
export const money = p => (p == null ? 'Price on request' : inr.format(p / 100));
export const rupees = p => (p == null ? '' : (p % 100 ? (p / 100).toFixed(2) : String(p / 100)));
export function parseMoney(v, label = 'Price') {
  v = String(v ?? '').replace(/[₹,\s]/g, '');
  if (!v) return null;
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(v)) throw new Invalid(`${label} must be an amount like 120 or 120.50.`);
  return Math.round(Number(v) * 100);
}
export function parseCount(v, label, { min = 0, empty = null } = {}) {
  v = String(v ?? '').trim();
  if (!v) return empty;
  if (!/^\d{1,7}$/.test(v) || Number(v) < min) throw new Invalid(`${label} must be a whole number, ${min} or more.`);
  return Number(v);
}

export const slugify = s => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'item';
export const safeUrl = u => (/^(\/(?![\/\\])|#|https?:\/\/|tel:|mailto:)/i.test(u) ? u : '');
export const img = f => (!f ? '/img/placeholder.svg' : f.startsWith('/') ? f : `/uploads/${f}`);
export const digits = s => String(s).replace(/\D/g, '');
export const waLink = (number, text) => `https://wa.me/${digits(number)}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
export const when = d => new Date(d.replace(' ', 'T') + 'Z').toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });

export const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const inline = s => esc(s)
  .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => (safeUrl(u) ? `<a href="${u}">${t}</a>` : t));

/** Simple text formatting: "## Heading", "- item", "1. item", **bold**, [text](link). Everything else is escaped. */
export function rich(text) {
  const out = [];
  let list = '', para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.join('<br>')}</p>`);
    if (list) out.push(`</${list}>`);
    para = []; list = '';
  };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const li = line.match(/^\s*(?:(-)|\d+\.)\s+(.*)/), h = line.match(/^(#{2,3})\s+(.*)/);
    if (li) {
      const tag = li[1] ? 'ul' : 'ol';
      if (list !== tag) { flush(); list = tag; out.push(`<${tag}>`); }
      out.push(`<li>${inline(li[2])}</li>`);
    } else if (h) { flush(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); }
    else if (!line.trim()) flush();
    else { if (list) flush(); para.push(inline(line)); }
  }
  flush();
  return out.join('\n');
}

export const lines = s => String(s ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
/** "Fragrance: Rose" on each line becomes [['Fragrance', 'Rose']]. A line without a colon has no name. */
export const specList = s => lines(s).map(l => { const i = l.indexOf(':'); return i < 0 ? ['', l] : [l.slice(0, i).trim(), l.slice(i + 1).trim()]; });

export const STATUSES = ['new', 'confirmed', 'dispatched', 'delivered', 'cancelled'];
export function totals(items, delivery) {
  const subtotal = items.reduce((n, i) => n + (i.price ?? 0) * i.qty, 0);
  return { subtotal, total: subtotal + (delivery ?? 0), unpriced: items.filter(i => i.price == null).length };
}
