import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import sharp from 'sharp';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { db, DATA_DIR, UPLOADS, settings, saveSettings, DEFAULTS } from './db.js';
import { Invalid, STATUSES, checkPassword, hashPassword, parseCount, parseMoney, rupees, safeUrl, sha, slugify, token, totals, waLink } from './lib.js';

export const admin = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 8, fields: 200 } });

/* ---------- photos: always decoded and re-encoded, never stored as sent ---------- */
async function savePhoto(file) {
  try {
    const input = sharp(file.buffer, { limitInputPixels: 60e6 });
    const { format } = await input.metadata();
    if (!['jpeg', 'png', 'webp', 'gif', 'heif'].includes(format)) throw new Error('format');
    const name = `${randomBytes(12).toString('hex')}.webp`;
    await input.rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(UPLOADS, name));
    return name;
  } catch {
    throw new Invalid('That photo could not be read. Please use a JPG, PNG or WebP file.');
  }
}
const dropPhoto = f => { if (f && !f.startsWith('/')) fs.rmSync(path.join(UPLOADS, path.basename(f)), { force: true }); };

/* ---------- login ---------- */
const cookieOpts = req => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/admin' });
const WEEK = 7 * 864e5;
const DUMMY = hashPassword('x');
admin.use((req, res, next) => {
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
  const t = req.cookies.sid;
  req.user = t && db.prepare('SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ? AND s.expires > ?').get(sha(t), Date.now());
  res.locals.user = req.user;
  next();
});
admin.get('/login', (req, res) => (req.user ? res.redirect('/admin') : res.render('admin/login', { error: '' })));
admin.post('/login', rateLimit({ windowMs: 15 * 60e3, limit: 10, skipSuccessfulRequests: true, message: 'Too many attempts. Wait 15 minutes and try again.' }), (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(req.body.username ?? '').trim());
  const ok = checkPassword(String(req.body.password ?? '').slice(0, 200), u?.pass ?? DUMMY);
  if (!u || !ok) return res.status(401).render('admin/login', { error: 'Wrong username or password.' });
  const t = token();
  db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sha(t), u.id, Date.now() + WEEK);
  res.cookie('sid', t, { ...cookieOpts(req), maxAge: WEEK }).redirect('/admin');
});
admin.use((req, res, next) => (req.user ? next() : res.redirect('/admin/login')));
admin.post('/logout', (req, res) => {
  db.prepare('DELETE FROM sessions WHERE hash = ?').run(sha(req.cookies.sid));
  res.clearCookie('sid', cookieOpts(req)).redirect('/admin/login');
});

/* ---------- one-time notices after a redirect ---------- */
const NOTES = { saved: 'Saved.', added: 'Added.', deleted: 'Deleted.', copied: 'Copied. The copy is hidden until you switch it on.', password: 'Password changed. Other devices have been signed out.' };
admin.use((req, res, next) => {
  res.locals.note = Object.hasOwn(NOTES, String(req.query.done)) ? NOTES[req.query.done] : '';
  res.locals.newOrders = db.prepare("SELECT count(*) n FROM orders WHERE status = 'new'").get().n;
  next();
});

/* ---------- dashboard ---------- */
admin.get('/', (req, res) => {
  const low = parseCount(settings().low_stock, 'Low stock level') ?? 0;
  const one = sql => db.prepare(sql).get().n;
  res.render('admin/dashboard', {
    title: 'Dashboard',
    open: one("SELECT count(*) n FROM orders WHERE status IN ('confirmed', 'dispatched')"),
    month: one("SELECT COALESCE(SUM(i.price * i.qty), 0) n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status <> 'cancelled' AND o.created_at >= datetime('now', '-30 days')"),
    live: one('SELECT count(*) n FROM products WHERE active = 1'),
    unpriced: one('SELECT count(*) n FROM products WHERE active = 1 AND price IS NULL'),
    lowStock: db.prepare('SELECT id, name, pack, stock FROM products WHERE active = 1 AND stock <= ? ORDER BY stock LIMIT 10').all(low),
    recent: listOrders('', [], 'LIMIT 6'),
  });
});

/* ---------- products and content: one form engine, described by data ---------- */
const options = table => () => [['', 'None'], ...db.prepare(`SELECT id, name FROM ${table} ORDER BY sort, name`).all().map(r => [r.id, r.name])];
const TYPES = [['banners', 'Banners'], ['categories', 'Category grid'], ['featured', 'Featured products'], ['brands', 'Brand list'], ['text', 'Text and photo'], ['contact', 'Contact details']];
const RICH = 'Leave an empty line between paragraphs. Start a line with "## " for a heading or "- " for a list. **Two stars** make bold. [Link text](/shop) makes a link.';
const LINK = 'A page on this site, like /shop or /p/about, or a full https:// address.';
const active = { name: 'active', label: 'Show on website', type: 'checkbox', default: 1 };
const named = one => [
  { name: 'name', label: 'Name', required: true, max: 80 },
  { name: 'image', label: one === 'brand' ? 'Logo' : 'Photo', type: 'image' },
  active,
];
const button = [
  { name: 'btn_label', label: 'Button text', max: 40, help: 'Leave empty for no button.' },
  { name: 'btn_link', label: 'Button link', type: 'url', max: 300, help: LINK },
];
const RES = {
  products: {
    title: 'Products', one: 'product', label: 'name', slug: 'name', view: p => `/product/${p.slug}`,
    fields: [
      { name: 'name', label: 'Product name', required: true, max: 140 },
      { name: 'category_id', label: 'Category', type: 'select', options: options('categories'), ref: true, half: true },
      { name: 'brand_id', label: 'Brand', type: 'select', options: options('brands'), ref: true, half: true },
      { name: 'pack', label: 'Pack size', max: 80, help: 'For example: 100 g, or box of 72.' },
      { name: 'price', label: 'Wholesale price (₹)', type: 'money', half: true, help: 'Empty shows "Price on request".' },
      { name: 'mrp', label: 'MRP (₹)', type: 'money', half: true },
      { name: 'stock', label: 'Stock', type: 'count', half: true, help: 'Empty means stock is not counted.' },
      { name: 'min_qty', label: 'Minimum quantity', type: 'count', min: 1, empty: 1, default: 1, half: true },
      { name: 'description', label: 'Description', type: 'textarea', max: 5000, help: RICH },
      { name: 'photos', label: 'Photos', type: 'photos' },
      { name: 'featured', label: 'Feature on home page', type: 'checkbox' },
      active,
    ],
  },
  categories: { title: 'Categories', one: 'category', label: 'name', slug: 'name', sortable: true, fields: named('category'), view: c => `/shop?category=${c.slug}`, onDelete: 'Its products stay, without a category.' },
  brands: { title: 'Brands', one: 'brand', label: 'name', slug: 'name', sortable: true, fields: named('brand'), view: b => `/shop?brand=${b.slug}`, onDelete: 'Its products stay, without a brand.' },
  sections: {
    title: 'Home page', one: 'section', label: 'title', sortable: true, view: () => '/', intro: 'The home page shows these sections from top to bottom.',
    detail: s => Object.fromEntries(TYPES)[s.type],
    fields: [
      { name: 'type', label: 'Shows', type: 'select', options: () => TYPES },
      { name: 'title', label: 'Heading', required: true, max: 120, help: 'The Banners section does not show its heading.' },
      { name: 'body', label: 'Text', type: 'textarea', max: 5000, help: RICH },
      { name: 'image', label: 'Photo (for "Text and photo")', type: 'image' }, ...button, active,
    ],
  },
  banners: {
    title: 'Banners', one: 'banner', label: 'title', sortable: true, view: () => '/', intro: 'With more than one banner, visitors can swipe between them.',
    fields: [{ name: 'title', label: 'Heading', required: true, max: 120 }, { name: 'body', label: 'Text', type: 'textarea', max: 400 }, { name: 'image', label: 'Photo', type: 'image' }, ...button, active],
  },
  pages: {
    title: 'Pages', one: 'page', label: 'title', slug: 'title', sortable: true, view: p => `/p/${p.slug}`, intro: 'To link to a page, add its address under Menus.', detail: p => `/p/${p.slug}`,
    fields: [{ name: 'title', label: 'Title', required: true, max: 120 }, { name: 'body', label: 'Text', type: 'textarea', rows: 18, max: 50000, help: RICH }, active],
  },
  menu: {
    title: 'Menus', one: 'menu link', label: 'label', sortable: true, detail: m => `${m.place === 'header' ? 'Top menu' : 'Footer'}: ${m.url}`,
    fields: [{ name: 'label', label: 'Text', required: true, max: 40 }, { name: 'url', label: 'Link', type: 'url', required: true, max: 300, help: LINK },
      { name: 'place', label: 'Where', type: 'select', options: () => [['header', 'Top menu'], ['footer', 'Footer']] }, active],
  },
};
admin.param('res', (req, res, next, name) => {
  if (!Object.hasOwn(RES, name)) return next('router');
  req.r = { key: name, ...RES[name] };
  next();
});
admin.param('id', (req, res, next, id) => {
  if (!/^\d{1,9}$/.test(id)) return next('router');
  req.row = req.r && db.prepare(`SELECT * FROM ${req.r.key} WHERE id = ?`).get(id);
  return req.r && !req.row ? next('router') : next();
});
const RP = '/:res';
const photosOf = id => db.prepare('SELECT * FROM product_images WHERE product_id = ? ORDER BY sort, id').all(id);

function readFields(r, body) {
  const out = {};
  for (const f of r.fields) {
    const v = String(body[f.name] ?? '').trim();
    if (f.type === 'image' || f.type === 'photos') continue;
    if (f.type === 'checkbox') { out[f.name] = v ? 1 : 0; continue; }
    if (f.required && !v) throw new Invalid(`${f.label} is needed.`);
    if (f.max && v.length > f.max) throw new Invalid(`${f.label} is too long (up to ${f.max} characters).`);
    if (f.type === 'money') out[f.name] = parseMoney(v, f.label);
    else if (f.type === 'count') out[f.name] = parseCount(v, f.label, f);
    else if (f.type === 'select') {
      if (!f.options().some(([k]) => String(k) === v)) throw new Invalid(`Choose a valid option for ${f.label}.`);
      out[f.name] = f.ref ? Number(v) || null : v;
    } else if (f.type === 'url') {
      if (v && !safeUrl(v)) throw new Invalid(`${f.label} must start with / or https://`);
      out[f.name] = v;
    } else out[f.name] = v;
  }
  if (out.price != null && out.mrp != null && out.price > out.mrp) throw new Invalid('Wholesale price is higher than the MRP. Please check both.');
  return out;
}
function uniqueSlug(table, text) {
  const base = slugify(text), has = db.prepare(`SELECT 1 FROM ${table} WHERE slug = ?`);
  let s = base;
  for (let i = 2; has.get(s); i++) s = `${base}-${i}`;
  return s;
}
function insert(table, row) {
  const k = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${k.join()}) VALUES (${k.map(x => '@' + x).join()})`).run(row).lastInsertRowid;
}
const update = (table, id, row) => db.prepare(`UPDATE ${table} SET ${Object.keys(row).map(k => `${k} = @${k}`).join()} WHERE id = @id`).run({ ...row, id });

function productList(req, res) {
  const q = String(req.query.q ?? '').trim().slice(0, 80), show = String(req.query.show ?? '');
  const where = ["(p.name || ' ' || p.pack || ' ' || COALESCE(c.name, '') || ' ' || COALESCE(b.name, '')) LIKE ? ESCAPE '\\'"];
  const args = [`%${q.replace(/[\\%_]/g, '\\$&')}%`];
  if (show === 'unpriced') where.push('p.price IS NULL');
  if (show === 'hidden') where.push('p.active = 0');
  if (show === 'low') { where.push('p.stock <= ?'); args.push(parseCount(settings().low_stock, 'Low stock level') ?? 0); }
  const from = `FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands b ON b.id = p.brand_id WHERE ${where.join(' AND ')}`;
  const count = db.prepare(`SELECT count(*) n ${from}`).get(...args).n, pages = Math.max(1, Math.ceil(count / 50));
  const n = Math.min(pages, Math.max(1, parseInt(req.query.page) || 1));
  const rows = db.prepare(`SELECT p.*, c.name category, b.name brand, COALESCE((SELECT file FROM product_images i WHERE i.product_id = p.id ORDER BY sort, id LIMIT 1), c.image) image
    ${from} ORDER BY p.id DESC LIMIT 50 OFFSET ?`).all(...args, (n - 1) * 50);
  res.render('admin/products', { title: 'Products', rows, q, show, count, pages, n });
}
admin.post('/products/bulk', (req, res) => {
  const set = db.prepare('UPDATE products SET price = ?, mrp = ?, stock = ? WHERE id = ?');
  const get = db.prepare('SELECT name, price, mrp, stock FROM products WHERE id = ?');
  db.transaction(() => {
    for (const id of [req.body.ids ?? []].flat()) {
      const p = get.get(id);
      if (!p) continue;
      const b = k => req.body[`${k}_${id}`];
      const price = parseMoney(b('price'), `${p.name}: price`), mrp = parseMoney(b('mrp'), `${p.name}: MRP`), stock = parseCount(b('stock'), `${p.name}: stock`);
      if (price != null && mrp != null && price > mrp) throw new Invalid(`${p.name}: wholesale price is higher than the MRP.`);
      // An order may have changed stock since this page loaded, so only write stock the admin actually edited.
      set.run(price, mrp, String(b('stock') ?? '').trim() === String(b('was') ?? '') ? p.stock : stock, id);
    }
  })();
  res.redirect('/admin/products?done=saved');
});

const form = (req, res, row, error = '') => res.status(error ? 400 : 200).render('admin/form', {
  title: row.id ? `Edit ${req.r.one}` : `Add ${req.r.one}`, r: req.r, row, error, photos: row.id && req.r.key === 'products' ? photosOf(row.id) : [],
});
const show = f => (f.type === 'money' ? rupees : v => v);

/* Orders routes sit before the generic ones below. */
const orders = Router({ mergeParams: true });
admin.use('/orders', orders);
const setts = Router();
admin.use('/settings', setts);
admin.get('/account', (req, res) => res.render('admin/account', { title: 'Account', error: '' }));
admin.post('/account', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const name = String(req.body.username ?? '').trim(), pw = String(req.body.password ?? '');
  const fail = error => res.status(400).render('admin/account', { title: 'Account', error });
  if (!checkPassword(String(req.body.current ?? '').slice(0, 200), u.pass)) return fail('Current password is wrong.');
  if (!/^[\w.@-]{3,60}$/.test(name)) return fail('Username needs 3 or more letters or numbers, without spaces.');
  if (pw.length < 10 || pw.length > 200) return fail('New password needs at least 10 characters.');
  db.prepare('UPDATE users SET username = ?, pass = ? WHERE id = ?').run(name, hashPassword(pw), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND hash <> ?').run(u.id, sha(req.cookies.sid));
  res.redirect('/admin/account?done=password');
});
admin.get('/backup', async (req, res) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
  const clean = () => fs.rmSync(tmp, { recursive: true, force: true });
  try { await db.backup(path.join(tmp, 'store.db')); } catch (e) { clean(); throw e; }
  res.attachment(`store-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`);
  const tar = spawn('tar', ['-czf', '-', '-C', tmp, 'store.db', '-C', DATA_DIR, 'uploads'], { stdio: ['ignore', 'pipe', 'inherit'] });
  tar.on('error', e => { console.error(e); clean(); res.destroy(); });
  tar.on('close', code => { clean(); if (code) res.destroy(); });
  tar.stdout.pipe(res);
});

admin.get(RP, (req, res) => {
  if (req.r.key === 'products') return productList(req, res);
  res.render('admin/list', { title: req.r.title, r: req.r, rows: db.prepare(`SELECT * FROM ${req.r.key} ORDER BY ${req.r.key === 'menu' ? 'place DESC, ' : ''}sort, id`).all() });
});
admin.get(`${RP}/new`, (req, res) => form(req, res, Object.fromEntries(req.r.fields.map(f => [f.name, f.default ?? '']))));
admin.get(`${RP}/:id`, (req, res) => form(req, res, Object.fromEntries([['id', req.row.id], ['slug', req.row.slug], ...req.r.fields.filter(f => f.type !== 'photos').map(f => [f.name, show(f)(req.row[f.name])])])));

async function save(req, res) {
  const { r, row } = req, files = req.files ?? [];
  const fresh = [];
  try {
    const data = readFields(r, req.body);
    for (const f of files) fresh.push(await savePhoto(f));
    const old = [];
    const image = r.fields.some(f => f.type === 'image');
    if (image && (fresh.length || req.body.image_remove)) { data.image = fresh[0] ?? null; old.push(row?.image, ...fresh.slice(1)); }
    db.transaction(() => {
      let id = row?.id;
      if (id) update(r.key, id, data);
      else {
        if (r.slug) data.slug = uniqueSlug(r.key, data[r.slug]);
        if (r.sortable) data.sort = db.prepare(`SELECT COALESCE(MAX(sort), 0) + 1 n FROM ${r.key}`).get().n;
        id = insert(r.key, data);
      }
      if (r.key !== 'products') return;
      for (const p of photosOf(id)) {
        if ([req.body.photo_remove ?? []].flat().includes(String(p.id))) { db.prepare('DELETE FROM product_images WHERE id = ?').run(p.id); old.push(p.file); }
        else db.prepare('UPDATE product_images SET sort = ? WHERE id = ?').run(req.body.photo_main === String(p.id) ? 0 : p.sort || 1, p.id);
        if (req.body.photo_main && req.body.photo_main !== String(p.id)) db.prepare('UPDATE product_images SET sort = MAX(sort, 1) WHERE id = ?').run(p.id);
      }
      const add = db.prepare('INSERT INTO product_images (product_id, file, sort) VALUES (?, ?, 1)');
      for (const f of fresh) add.run(id, f);
    })();
    old.forEach(dropPhoto);
    res.redirect(`/admin/${r.key}?done=${row ? 'saved' : 'added'}`);
  } catch (e) {
    fresh.forEach(dropPhoto);
    if (!(e instanceof Invalid)) throw e;
    // Show the form again with what was typed.
    const typed = Object.fromEntries(r.fields.filter(f => !['image', 'photos'].includes(f.type)).map(f => [f.name, req.body[f.name] ?? '']));
    form(req, res, { id: row?.id, slug: row?.slug, image: row?.image, ...typed }, e.message + (files.length ? ' Please choose your photos again.' : ''));
  }
}
const photos = upload.array('photos', 8);
admin.post(RP, photos, save);
admin.post(`${RP}/:id`, photos, save);

admin.post(`${RP}/:id/delete`, (req, res) => {
  const files = req.r.key === 'products' ? photosOf(req.row.id).map(p => p.file) : [req.row.image];
  db.prepare(`DELETE FROM ${req.r.key} WHERE id = ?`).run(req.row.id);
  files.forEach(dropPhoto);
  res.redirect(`/admin/${req.r.key}?done=deleted`);
});
admin.post(`${RP}/:id/toggle`, (req, res) => {
  update(req.r.key, req.row.id, { active: req.row.active ? 0 : 1 });
  res.redirect(`/admin/${req.r.key}?done=saved`);
});
admin.post(`${RP}/:id/move`, (req, res, next) => {
  if (!req.r.sortable) return next('router');
  const { key } = req.r;
  const ids = db.prepare(`SELECT id FROM ${key} ${key === 'menu' ? 'WHERE place = ?' : ''} ORDER BY sort, id`).all(...(key === 'menu' ? [req.row.place] : [])).map(x => x.id);
  const i = ids.indexOf(req.row.id), j = i + (req.body.dir === 'up' ? -1 : 1);
  if (ids[j] !== undefined) {
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const set = db.prepare(`UPDATE ${key} SET sort = ? WHERE id = ?`);
    db.transaction(() => ids.forEach((id, n) => set.run(n + 1, id)))();
  }
  res.redirect(`/admin/${key}`);
});
admin.post('/products/:id/copy', (req, res, next) => {
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return next('router');
  const { id, created_at, ...rest } = p;
  const copies = photosOf(id).map(ph => {
    const file = `${randomBytes(12).toString('hex')}.webp`;
    fs.copyFileSync(path.join(UPLOADS, ph.file), path.join(UPLOADS, file));
    return { file, sort: ph.sort };
  });
  const nid = db.transaction(() => {
    const name = `${p.name} (copy)`;
    const n = insert('products', { ...rest, name, slug: uniqueSlug('products', p.name), active: 0 });
    copies.forEach(c => insert('product_images', { ...c, product_id: n }));
    return n;
  })();
  res.redirect(`/admin/products/${nid}?done=copied`);
});

/* ---------- orders ---------- */
function listOrders(where, args, tail) {
  return db.prepare(`SELECT o.*, (SELECT COALESCE(SUM(price * qty), 0) FROM order_items WHERE order_id = o.id) + COALESCE(o.delivery, 0) total,
    (SELECT count(*) FROM order_items WHERE order_id = o.id) lines, (SELECT count(*) FROM order_items WHERE order_id = o.id AND price IS NULL) unpriced
    FROM orders o ${where} ORDER BY o.id DESC ${tail}`).all(...args);
}
orders.param('id', (req, res, next, id) => {
  req.order = /^\d{1,9}$/.test(id) && db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  return req.order ? next() : next('router');
});
const itemsOf = id => db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(id);
/** Move stock for one line. Positive qty takes from stock, negative puts it back. */
function takeStock(item, qty) {
  if (!item.product_id || !qty) return;
  const p = db.prepare('SELECT stock FROM products WHERE id = ?').get(item.product_id);
  if (p?.stock == null) return;
  if (p.stock < qty) throw new Invalid(`Only ${p.stock} of ${item.name} left in stock.`);
  db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?').run(qty, item.product_id);
}
orders.get('/', (req, res) => {
  const status = STATUSES.includes(req.query.status) ? req.query.status : '', q = String(req.query.q ?? '').trim().slice(0, 60);
  const args = [], w = [];
  if (status) { w.push('o.status = ?'); args.push(status); }
  if (q) {
    w.push("(o.name LIKE ? ESCAPE '\\' OR o.phone LIKE ? ESCAPE '\\' OR 'MA-' || (1000 + o.id) LIKE ? ESCAPE '\\')");
    args.push(...Array(3).fill(`%${q.replace(/[\\%_]/g, '\\$&')}%`));
  }
  const where = w.length ? `WHERE ${w.join(' AND ')}` : '';
  const pages = Math.max(1, Math.ceil(db.prepare(`SELECT count(*) n FROM orders o ${where}`).get(...args).n / 50));
  const n = Math.min(pages, Math.max(1, parseInt(req.query.page) || 1));
  const counts = Object.fromEntries(db.prepare('SELECT status, count(*) n FROM orders GROUP BY status').all().map(r => [r.status, r.n]));
  res.render('admin/orders', { title: 'Orders', rows: listOrders(where, args, `LIMIT 50 OFFSET ${(n - 1) * 50}`), status, q, counts, pages, n });
});
const orderPage = (req, res, error = '') => {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.order.id), items = itemsOf(o.id);
  res.status(error ? 400 : 200).render('admin/order', {
    title: `Order MA-${1000 + o.id}`, o, items, t: totals(items, o.delivery), error, wa: waLink(`91${o.phone}`, `Hello ${o.name}, about your order MA-${1000 + o.id} with ${settings().name}:`),
    products: db.prepare('SELECT id, name, pack FROM products ORDER BY name').all(),
  });
};
orders.get('/:id', (req, res) => orderPage(req, res));
const guard = fn => (req, res) => {
  try { db.transaction(() => fn(req))(); } catch (e) {
    if (e instanceof Invalid) return orderPage(req, res, e.message);
    throw e;
  }
  res.redirect(`/admin/orders/${req.order.id}?done=saved`);
};
orders.post('/:id/status', guard(req => {
  const { status } = req.body, was = req.order.status;
  if (!STATUSES.includes(status)) throw new Invalid('Choose a status.');
  if ((status === 'cancelled') !== (was === 'cancelled')) for (const i of itemsOf(req.order.id)) takeStock(i, status === 'cancelled' ? -i.qty : i.qty);
  update('orders', req.order.id, { status });
}));
orders.post('/:id/items', guard(req => {
  const { id, status } = req.order, live = status !== 'cancelled';
  for (const i of itemsOf(id)) {
    const qty = parseCount(req.body[`qty_${i.id}`], `${i.name}: quantity`) ?? 0, price = parseMoney(req.body[`price_${i.id}`], `${i.name}: price`);
    if (live) takeStock(i, qty - i.qty);
    if (qty) update('order_items', i.id, { qty, price });
    else db.prepare('DELETE FROM order_items WHERE id = ?').run(i.id);
  }
  const p = req.body.add_id && db.prepare('SELECT * FROM products WHERE id = ?').get(req.body.add_id);
  if (p) {
    const item = { order_id: id, product_id: p.id, name: p.name, pack: p.pack, price: p.price, qty: parseCount(req.body.add_qty, 'Quantity', { min: 1, empty: 1 }) };
    if (live) takeStock(item, item.qty);
    insert('order_items', item);
  }
  if (!itemsOf(id).length) throw new Invalid('An order needs at least one item. To remove the whole order, delete it.');
  update('orders', id, { delivery: parseMoney(req.body.delivery, 'Delivery') });
}));
orders.post('/:id/details', guard(req => {
  const row = {};
  for (const [k, max, need] of [['name', 100, 1], ['phone', 10, 1], ['address', 400, 1], ['city', 60, 1], ['pincode', 6, 1], ['gstin', 15], ['payment', 60], ['note', 500], ['admin_note', 2000]]) {
    row[k] = String(req.body[k] ?? '').trim().slice(0, max);
    if (need && !row[k]) throw new Invalid('Name, phone, address, city and PIN code are needed.');
  }
  if (!/^\d{10}$/.test(row.phone)) throw new Invalid('Phone must be 10 digits.');
  update('orders', req.order.id, row);
}));
orders.post('/:id/delete', (req, res) => {
  db.transaction(() => {
    if (!['cancelled', 'delivered'].includes(req.order.status)) for (const i of itemsOf(req.order.id)) takeStock(i, -i.qty);
    db.prepare('DELETE FROM orders WHERE id = ?').run(req.order.id);
  })();
  res.redirect('/admin/orders?done=deleted');
});

/* ---------- website settings ---------- */
const S = (name, label, extra = {}) => ({ name, label, max: 300, ...extra });
const GROUPS = {
  business: ['Business details', [
    S('name', 'Business name', { required: true }), S('tagline', 'Tagline'), S('contact_person', 'Contact person'),
    S('phone', 'Phone', { half: true }), S('whatsapp', 'WhatsApp number', { half: true, required: true, help: 'With country code, like +91 98981 43281. Orders are sent here.' }),
    S('email', 'Email'), S('address', 'Address', { type: 'textarea', rows: 3 }), S('hours', 'Opening hours', { type: 'textarea', rows: 3, help: 'Empty hides the opening hours.' }),
    S('map_link', 'Google Maps link', { type: 'url', max: 600 }), S('facebook', 'Facebook link', { type: 'url' }), S('instagram', 'Instagram link', { type: 'url' }), S('gstin', 'GSTIN'),
  ]],
  look: ['Look', [
    S('logo', 'Logo', { type: 'image' }),
    S('color_accent', 'Accent colour', { type: 'color', half: true }), S('color_button', 'Button and link colour', { type: 'color', half: true, help: 'Keep it dark enough for white text.' }),
    S('color_bg', 'Page background', { type: 'color', half: true }), S('color_soft', 'Panel background', { type: 'color', half: true }), S('color_text', 'Text colour', { type: 'color', half: true }),
    S('custom_css', 'Custom CSS', { type: 'textarea', max: 20000, help: 'For a web designer. Empty is fine.' }),
  ]],
  selling: ['Orders and prices', [
    S('accept_orders', 'Take orders on the website', { type: 'checkbox' }), S('closed_message', 'Message when orders are off'),
    S('show_prices', 'Show prices', { type: 'checkbox', help: 'When off, every product says "Price on request".' }),
    S('min_order', 'Minimum order (₹)', { type: 'money', half: true }), S('low_stock', 'Low stock warning at', { type: 'count', half: true }),
    S('delivery_charge', 'Delivery charge (₹)', { type: 'money', half: true, help: 'Empty means "confirmed after ordering". 0 means free.' }), S('free_above', 'Free delivery above (₹)', { type: 'money', half: true }),
    S('payments', 'Payment choices, one per line', { type: 'textarea', rows: 4 }),
  ]],
  texts: ['Notices and Google', [
    S('announcement', 'Notice at the top of every page', { help: 'Empty hides it.' }), S('footer_text', 'Footer text'),
    S('meta_title', 'Title shown on Google', { max: 120 }), S('meta_description', 'Description shown on Google', { type: 'textarea', rows: 3 }),
  ]],
};
setts.param('group', (req, res, next, g) => {
  if (!Object.hasOwn(GROUPS, g)) return next('router');
  [req.title, req.fields] = GROUPS[g];
  next();
});
const settingsPage = (req, res, row, error = '') => res.status(error ? 400 : 200).render('admin/settings', { title: req.title, group: req.params.group, fields: req.fields, row, error });
setts.get('/', (req, res) => res.redirect('/admin/settings/business'));
setts.get('/:group', (req, res) => settingsPage(req, res, settings()));
setts.post('/:group', photos, async (req, res) => {
  let fresh;
  try {
    const parsed = readFields({ fields: req.fields.filter(f => f.type !== 'color') }, req.body), out = {};
    for (const f of req.fields) {
      const v = String(req.body[f.name] ?? '').trim();
      if (f.type === 'color') { if (!/^#[0-9a-f]{6}$/i.test(v)) throw new Invalid(`${f.label} must be a colour like #F37021.`); out[f.name] = v; }
      else if (f.type === 'checkbox') out[f.name] = parsed[f.name] ? '1' : '';
      else if (f.type === 'money') out[f.name] = rupees(parsed[f.name]);
      else if (f.type !== 'image') out[f.name] = String(parsed[f.name] ?? '');
    }
    const old = settings().logo;
    if (req.files?.length) out.logo = fresh = await savePhoto(req.files[0]);
    else if (req.body.image_remove) out.logo = DEFAULTS.logo;
    saveSettings(out);
    if (out.logo && out.logo !== old) dropPhoto(old);
    res.redirect(`/admin/settings/${req.params.group}?done=saved`);
  } catch (e) {
    dropPhoto(fresh);
    if (!(e instanceof Invalid)) throw e;
    settingsPage(req, res, { ...settings(), ...req.body }, e.message);
  }
});
