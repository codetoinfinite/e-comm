import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import sharp from 'sharp';
import { createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { DEFAULTS, HitStore, all, batch, client, get, insert, run, saveSettings, settings, tx, update } from './db.js';
import { Invalid, STATUSES, checkPassword, hashPassword, parseCount, parseMoney, rupees, safeUrl, sha, slugify, token, totals, waLink } from './lib.js';

export const admin = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 8, fields: 200 } });

/* ---------- photos: always decoded and re-encoded, never stored as sent ---------- */
const photoName = () => `${randomBytes(12).toString('hex')}.webp`;
async function savePhoto(file) {
  let data;
  try {
    const input = sharp(file.buffer, { limitInputPixels: 60e6 });
    const { format } = await input.metadata();
    if (!['jpeg', 'png', 'webp', 'gif', 'heif'].includes(format)) throw new Error('format');
    data = await input.rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
  } catch {
    throw new Invalid('That photo could not be read. Please use a JPG, PNG or WebP file.');
  }
  const name = photoName();
  await run('INSERT INTO photos VALUES (?, ?)', name, data);
  return name;
}
const dropPhotos = files => batch(files.filter(Boolean).map(f => ['DELETE FROM photos WHERE file = ?', [f]]));

/* ---------- login ---------- */
const cookieOpts = req => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/admin' });
const WEEK = 7 * 864e5;
const DUMMY = hashPassword('x');
admin.use(async (req, res, next) => {
  res.set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex');
  const t = req.cookies.sid;
  req.user = t && await get('SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ? AND s.expires > ?', sha(t), Date.now());
  res.locals.user = req.user;
  next();
});
admin.get('/login', (req, res) => (req.user ? res.redirect('/admin') : res.render('admin/login', { error: '' })));
admin.post('/login', rateLimit({ windowMs: 15 * 60e3, limit: 10, store: new HitStore('login'), skipSuccessfulRequests: true, message: 'Too many attempts. Wait 15 minutes and try again.' }), async (req, res) => {
  const u = await get('SELECT * FROM users WHERE username = ?', String(req.body.username ?? '').trim());
  const ok = checkPassword(String(req.body.password ?? '').slice(0, 200), u?.pass ?? DUMMY);
  if (!u || !ok) return res.status(401).render('admin/login', { error: 'Wrong username or password.' });
  const t = token();
  await batch([['DELETE FROM sessions WHERE expires < ?', [Date.now()]], ['INSERT INTO sessions VALUES (?, ?, ?)', [sha(t), u.id, Date.now() + WEEK]]]);
  res.cookie('sid', t, { ...cookieOpts(req), maxAge: WEEK }).redirect('/admin');
});
admin.use((req, res, next) => (req.user ? next() : res.redirect('/admin/login')));
admin.post('/logout', async (req, res) => {
  await run('DELETE FROM sessions WHERE hash = ?', sha(req.cookies.sid));
  res.clearCookie('sid', cookieOpts(req)).redirect('/admin/login');
});

/* ---------- one-time notices after a redirect ---------- */
const NOTES = { saved: 'Saved.', added: 'Added.', deleted: 'Deleted.', copied: 'Copied. The copy is hidden until you switch it on.', password: 'Password changed. Other devices have been signed out.' };
admin.use(async (req, res, next) => {
  res.locals.note = Object.hasOwn(NOTES, String(req.query.done)) ? NOTES[req.query.done] : '';
  res.locals.newOrders = (await get("SELECT count(*) n FROM orders WHERE status = 'new'")).n;
  next();
});

/* ---------- dashboard ---------- */
admin.get('/', async (req, res) => {
  const low = parseCount(settings().low_stock, 'Low stock level') ?? 0;
  const one = async sql => (await get(sql)).n;
  const [open, month, live, unpriced, lowStock, recent] = await Promise.all([
    one("SELECT count(*) n FROM orders WHERE status IN ('confirmed', 'dispatched')"),
    one("SELECT COALESCE(SUM(i.price * i.qty), 0) n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status <> 'cancelled' AND o.created_at >= datetime('now', '-30 days')"),
    one('SELECT count(*) n FROM products WHERE active = 1'),
    one('SELECT count(*) n FROM products WHERE active = 1 AND price IS NULL'),
    all('SELECT id, name, pack, stock FROM products WHERE active = 1 AND stock <= ? ORDER BY stock LIMIT 10', low),
    listOrders('', [], 'LIMIT 6'),
  ]);
  res.render('admin/dashboard', { title: 'Dashboard', open, month, live, unpriced, lowStock, recent });
});

/* ---------- products and content: one form engine, described by data ---------- */
const options = table => async () => [['', 'None'], ...(await all(`SELECT id, name FROM ${table} ORDER BY sort, name`)).map(r => [r.id, r.name])];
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
      { name: 'features', label: 'Features', type: 'textarea', max: 3000, help: 'One feature on each line.' },
      { name: 'specs', label: 'Specifications', type: 'textarea', max: 3000, help: 'One on each line, like "Fragrance: Rose". Brand, category and pack size are added for you.' },
      { name: 'how_to', label: 'How to use', type: 'textarea', max: 3000, help: 'One step on each line.' },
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
admin.param('res', async (req, res, next, name) => {
  if (!Object.hasOwn(RES, name)) return next('router');
  // Choices that come from the database are looked up here, once per request.
  const fields = await Promise.all(RES[name].fields.map(async f => (f.options ? { ...f, options: await f.options() } : f)));
  req.r = { key: name, ...RES[name], fields };
  next();
});
admin.param('id', async (req, res, next, id) => {
  if (!/^\d{1,9}$/.test(id)) return next('router');
  req.row = req.r && await get(`SELECT * FROM ${req.r.key} WHERE id = ?`, id);
  return req.r && !req.row ? next('router') : next();
});
const RP = '/:res';
const photosOf = id => all('SELECT * FROM product_images WHERE product_id = ? ORDER BY sort, id', id);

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
      if (!f.options.some(([k]) => String(k) === v)) throw new Invalid(`Choose a valid option for ${f.label}.`);
      out[f.name] = f.ref ? Number(v) || null : v;
    } else if (f.type === 'url') {
      if (v && !safeUrl(v)) throw new Invalid(`${f.label} must start with / or https://`);
      out[f.name] = v;
    } else out[f.name] = v;
  }
  if (out.price != null && out.mrp != null && out.price > out.mrp) throw new Invalid('Wholesale price is higher than the MRP. Please check both.');
  return out;
}
async function uniqueSlug(table, text) {
  const base = slugify(text);
  let s = base;
  for (let i = 2; await get(`SELECT 1 FROM ${table} WHERE slug = ?`, s); i++) s = `${base}-${i}`;
  return s;
}
async function productList(req, res) {
  const q = String(req.query.q ?? '').trim().slice(0, 80), show = String(req.query.show ?? '');
  const where = ["(p.name || ' ' || p.pack || ' ' || COALESCE(c.name, '') || ' ' || COALESCE(b.name, '')) LIKE ? ESCAPE '\\'"];
  const args = [`%${q.replace(/[\\%_]/g, '\\$&')}%`];
  if (show === 'unpriced') where.push('p.price IS NULL');
  if (show === 'hidden') where.push('p.active = 0');
  if (show === 'low') { where.push('p.stock <= ?'); args.push(parseCount(settings().low_stock, 'Low stock level') ?? 0); }
  const from = `FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands b ON b.id = p.brand_id WHERE ${where.join(' AND ')}`;
  const count = (await get(`SELECT count(*) n ${from}`, ...args)).n, pages = Math.max(1, Math.ceil(count / 50));
  const n = Math.min(pages, Math.max(1, parseInt(req.query.page) || 1));
  const rows = await all(`SELECT p.*, c.name category, b.name brand, COALESCE((SELECT file FROM product_images i WHERE i.product_id = p.id ORDER BY sort, id LIMIT 1), c.image) image
    ${from} ORDER BY p.id DESC LIMIT 50 OFFSET ?`, ...args, (n - 1) * 50);
  res.render('admin/products', { title: 'Products', rows, q, show, count, pages, n });
}
admin.post('/products/bulk', async (req, res) => {
  const ids = [req.body.ids ?? []].flat().slice(0, 100);
  await tx(async () => {
    const rows = await all(`SELECT id, name, stock FROM products WHERE id IN (${ids.map(() => '?').join()})`, ...ids);
    await batch(rows.map(p => {
      const b = k => req.body[`${k}_${p.id}`];
      const price = parseMoney(b('price'), `${p.name}: price`), mrp = parseMoney(b('mrp'), `${p.name}: MRP`), stock = parseCount(b('stock'), `${p.name}: stock`);
      if (price != null && mrp != null && price > mrp) throw new Invalid(`${p.name}: wholesale price is higher than the MRP.`);
      // An order may have changed stock since this page loaded, so only write stock the admin actually edited.
      const same = String(b('stock') ?? '').trim() === String(b('was') ?? '');
      return ['UPDATE products SET price = ?, mrp = ?, stock = ? WHERE id = ?', [price, mrp, same ? p.stock : stock, p.id]];
    }));
  });
  res.redirect('/admin/products?done=saved');
});

const form = async (req, res, row, error = '') => res.status(error ? 400 : 200).render('admin/form', {
  title: row.id ? `Edit ${req.r.one}` : `Add ${req.r.one}`, r: req.r, row, error, photos: row.id && req.r.key === 'products' ? await photosOf(row.id) : [],
});
const show = f => (f.type === 'money' ? rupees : v => v);

/* Orders routes sit before the generic ones below. */
const orders = Router({ mergeParams: true });
admin.use('/orders', orders);
const setts = Router();
admin.use('/settings', setts);
admin.get('/account', (req, res) => res.render('admin/account', { title: 'Account', error: '' }));
admin.post('/account', async (req, res) => {
  const u = await get('SELECT * FROM users WHERE id = ?', req.user.id);
  const name = String(req.body.username ?? '').trim(), pw = String(req.body.password ?? '');
  const fail = error => res.status(400).render('admin/account', { title: 'Account', error });
  if (!checkPassword(String(req.body.current ?? '').slice(0, 200), u.pass)) return fail('Current password is wrong.');
  if (!/^[\w.@-]{3,60}$/.test(name)) return fail('Username needs 3 or more letters or numbers, without spaces.');
  if (pw.length < 10 || pw.length > 200) return fail('New password needs at least 10 characters.');
  await batch([['UPDATE users SET username = ?, pass = ? WHERE id = ?', [name, hashPassword(pw), u.id]],
    ['DELETE FROM sessions WHERE user_id = ? AND hash <> ?', [u.id, sha(req.cookies.sid)]]]);
  res.redirect('/admin/account?done=password');
});
/** The whole database as SQL text, photos included. Logins in progress and attempt counts are left out. */
async function* dump() {
  const lit = v => (v == null ? 'NULL' : v instanceof ArrayBuffer ? `X'${Buffer.from(v).toString('hex')}'` : typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : String(v));
  const line = (t, row) => `INSERT INTO ${t} (${Object.keys(row).join()}) VALUES (${Object.values(row).map(lit).join()});\n`;
  const schema = await all("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'libsql_%' ORDER BY type = 'index', rowid");
  yield 'PRAGMA foreign_keys = OFF;\nBEGIN;\n' + schema.map(x => `${x.sql};\n`).join('');
  const tables = schema.filter(x => x.type === 'table' && !['photos', 'sessions', 'hits'].includes(x.name)).map(x => x.name);
  const results = await client.batch(tables.map(t => `SELECT * FROM ${t}`), 'read');
  for (const [i, t] of tables.entries()) for (const row of results[i].rows) yield line(t, row);
  for (const { file } of await all('SELECT file FROM photos')) {
    const row = await get('SELECT * FROM photos WHERE file = ?', file);
    if (row) yield line('photos', row);
  }
  yield 'COMMIT;\n';
}
admin.get('/backup', async (req, res) => {
  res.attachment(`store-backup-${new Date().toISOString().slice(0, 10)}.sql.gz`).type('application/gzip');
  await pipeline(Readable.from(dump()), createGzip(), res);
});

admin.get(RP, async (req, res) => {
  if (req.r.key === 'products') return productList(req, res);
  res.render('admin/list', { title: req.r.title, r: req.r, rows: await all(`SELECT * FROM ${req.r.key} ORDER BY ${req.r.key === 'menu' ? 'place DESC, ' : ''}sort, id`) });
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
    await tx(async () => {
      let id = row?.id;
      if (id) await update(r.key, id, data);
      else {
        if (r.slug) data.slug = await uniqueSlug(r.key, data[r.slug]);
        if (r.sortable) data.sort = (await get(`SELECT COALESCE(MAX(sort), 0) + 1 n FROM ${r.key}`)).n;
        id = await insert(r.key, data);
      }
      if (r.key !== 'products') return;
      const main = req.body.photo_main, changes = [];
      for (const p of await photosOf(id)) {
        if ([req.body.photo_remove ?? []].flat().includes(String(p.id))) { changes.push(['DELETE FROM product_images WHERE id = ?', [p.id]]); old.push(p.file); }
        else changes.push(['UPDATE product_images SET sort = ? WHERE id = ?', [main === String(p.id) ? 0 : p.sort || 1, p.id]]);
      }
      for (const f of fresh) changes.push(['INSERT INTO product_images (product_id, file, sort) VALUES (?, ?, 1)', [id, f]]);
      await batch(changes);
    });
    await dropPhotos(old);
    res.redirect(`/admin/${r.key}?done=${row ? 'saved' : 'added'}`);
  } catch (e) {
    await dropPhotos(fresh);
    if (!(e instanceof Invalid)) throw e;
    // Show the form again with what was typed.
    const typed = Object.fromEntries(r.fields.filter(f => !['image', 'photos'].includes(f.type)).map(f => [f.name, req.body[f.name] ?? '']));
    await form(req, res, { id: row?.id, slug: row?.slug, image: row?.image, ...typed }, e.message + (files.length ? ' Please choose your photos again.' : ''));
  }
}
const photos = upload.array('photos', 8);
const UNLINK = {
  categories: ['UPDATE products SET category_id = NULL WHERE category_id = ?'],
  brands: ['UPDATE products SET brand_id = NULL WHERE brand_id = ?'],
  products: ['DELETE FROM product_images WHERE product_id = ?', 'UPDATE order_items SET product_id = NULL WHERE product_id = ?'],
};
admin.post(RP, photos, save);
admin.post(`${RP}/:id`, photos, save);

admin.post(`${RP}/:id/delete`, async (req, res) => {
  const { key } = req.r, { id, image } = req.row;
  const files = key === 'products' ? (await photosOf(id)).map(p => p.file) : [image];
  // Links are cleared here as well as by foreign keys, which a hosted database may not enforce.
  await batch([...(UNLINK[key] ?? []).map(sql => [sql, [id]]), [`DELETE FROM ${key} WHERE id = ?`, [id]]]);
  await dropPhotos(files);
  res.redirect(`/admin/${req.r.key}?done=deleted`);
});
admin.post(`${RP}/:id/toggle`, async (req, res) => {
  await update(req.r.key, req.row.id, { active: req.row.active ? 0 : 1 });
  res.redirect(`/admin/${req.r.key}?done=saved`);
});
admin.post(`${RP}/:id/move`, async (req, res, next) => {
  if (!req.r.sortable) return next('router');
  const { key } = req.r;
  const ids = (await all(`SELECT id FROM ${key} ${key === 'menu' ? 'WHERE place = ?' : ''} ORDER BY sort, id`, ...(key === 'menu' ? [req.row.place] : []))).map(x => x.id);
  const i = ids.indexOf(req.row.id), j = i + (req.body.dir === 'up' ? -1 : 1);
  if (ids[j] !== undefined) {
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await batch(ids.map((id, n) => [`UPDATE ${key} SET sort = ? WHERE id = ?`, [n + 1, id]]));
  }
  res.redirect(`/admin/${key}`);
});
admin.post('/products/:id/copy', async (req, res, next) => {
  const p = await get('SELECT * FROM products WHERE id = ?', req.params.id);
  if (!p) return next('router');
  const { id, created_at, ...rest } = p;
  const nid = await tx(async () => {
    const n = await insert('products', { ...rest, name: `${p.name} (copy)`, slug: await uniqueSlug('products', p.name), active: 0 });
    await batch((await photosOf(id)).flatMap(ph => {
      const file = photoName();
      return [['INSERT INTO photos SELECT ?, data FROM photos WHERE file = ?', [file, ph.file]], ['INSERT INTO product_images (product_id, file, sort) VALUES (?, ?, ?)', [n, file, ph.sort]]];
    }));
    return n;
  });
  res.redirect(`/admin/products/${nid}?done=copied`);
});

/* ---------- orders ---------- */
function listOrders(where, args, tail) {
  return all(`SELECT o.*, (SELECT COALESCE(SUM(price * qty), 0) FROM order_items WHERE order_id = o.id) + COALESCE(o.delivery, 0) total,
    (SELECT count(*) FROM order_items WHERE order_id = o.id) lines, (SELECT count(*) FROM order_items WHERE order_id = o.id AND price IS NULL) unpriced
    FROM orders o ${where} ORDER BY o.id DESC ${tail}`, ...args);
}
orders.param('id', async (req, res, next, id) => {
  req.order = /^\d{1,9}$/.test(id) && await get('SELECT * FROM orders WHERE id = ?', id);
  return req.order ? next() : next('router');
});
const itemsOf = id => all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', id);
/** Move stock for one line. Positive qty takes from stock, negative puts it back. */
async function takeStock(item, qty) {
  if (!item.product_id || !qty) return;
  const { rowsAffected } = await run('UPDATE products SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL AND stock >= ?', qty, item.product_id, qty);
  if (rowsAffected) return;
  const p = await get('SELECT stock FROM products WHERE id = ?', item.product_id);
  if (p?.stock != null) throw new Invalid(`Only ${p.stock} of ${item.name} left in stock.`);
}
orders.get('/', async (req, res) => {
  const status = STATUSES.includes(req.query.status) ? req.query.status : '', q = String(req.query.q ?? '').trim().slice(0, 60);
  const args = [], w = [];
  if (status) { w.push('o.status = ?'); args.push(status); }
  if (q) {
    w.push("(o.name LIKE ? ESCAPE '\\' OR o.phone LIKE ? ESCAPE '\\' OR 'MA-' || (1000 + o.id) LIKE ? ESCAPE '\\')");
    args.push(...Array(3).fill(`%${q.replace(/[\\%_]/g, '\\$&')}%`));
  }
  const where = w.length ? `WHERE ${w.join(' AND ')}` : '';
  const pages = Math.max(1, Math.ceil((await get(`SELECT count(*) n FROM orders o ${where}`, ...args)).n / 50));
  const n = Math.min(pages, Math.max(1, parseInt(req.query.page) || 1));
  const counts = Object.fromEntries((await all('SELECT status, count(*) n FROM orders GROUP BY status')).map(r => [r.status, r.n]));
  res.render('admin/orders', { title: 'Orders', rows: await listOrders(where, args, `LIMIT 50 OFFSET ${(n - 1) * 50}`), status, q, counts, pages, n });
});
const orderPage = async (req, res, error = '') => {
  const o = await get('SELECT * FROM orders WHERE id = ?', req.order.id), items = await itemsOf(o.id);
  res.status(error ? 400 : 200).render('admin/order', {
    title: `Order MA-${1000 + o.id}`, o, items, t: totals(items, o.delivery), error, wa: waLink(`91${o.phone}`, `Hello ${o.name}, about your order MA-${1000 + o.id} with ${settings().name}:`),
    products: await all('SELECT id, name, pack FROM products ORDER BY name'),
  });
};
orders.get('/:id', (req, res) => orderPage(req, res));
const fresh = async req => { req.order = await get('SELECT * FROM orders WHERE id = ?', req.order.id) ?? {}; }; // re-read inside the transaction
const guard = fn => async (req, res) => {
  try { await tx(async () => { await fresh(req); await fn(req); }); } catch (e) {
    if (e instanceof Invalid) return orderPage(req, res, e.message);
    throw e;
  }
  res.redirect(`/admin/orders/${req.order.id}?done=saved`);
};
orders.post('/:id/status', guard(async req => {
  const { status } = req.body, was = req.order.status;
  if (!STATUSES.includes(status)) throw new Invalid('Choose a status.');
  if ((status === 'cancelled') !== (was === 'cancelled')) for (const i of await itemsOf(req.order.id)) await takeStock(i, status === 'cancelled' ? -i.qty : i.qty);
  await update('orders', req.order.id, { status });
}));
orders.post('/:id/items', guard(async req => {
  const { id, status } = req.order, live = status !== 'cancelled';
  for (const i of await itemsOf(id)) {
    const qty = parseCount(req.body[`qty_${i.id}`], `${i.name}: quantity`) ?? 0, price = parseMoney(req.body[`price_${i.id}`], `${i.name}: price`);
    if (live) await takeStock(i, qty - i.qty);
    if (qty === i.qty && price === i.price) continue;
    if (qty) await update('order_items', i.id, { qty, price });
    else await run('DELETE FROM order_items WHERE id = ?', i.id);
  }
  const p = req.body.add_id && await get('SELECT * FROM products WHERE id = ?', req.body.add_id);
  if (p) {
    const item = { order_id: id, product_id: p.id, name: p.name, pack: p.pack, price: p.price, qty: parseCount(req.body.add_qty, 'Quantity', { min: 1, empty: 1 }) };
    if (live) await takeStock(item, item.qty);
    await insert('order_items', item);
  }
  if (!(await itemsOf(id)).length) throw new Invalid('An order needs at least one item. To remove the whole order, delete it.');
  await update('orders', id, { delivery: parseMoney(req.body.delivery, 'Delivery') });
}));
orders.post('/:id/details', guard(async req => {
  const row = {};
  for (const [k, max, need] of [['name', 100, 1], ['phone', 10, 1], ['address', 400, 1], ['city', 60, 1], ['pincode', 6, 1], ['gstin', 15], ['payment', 60], ['note', 500], ['admin_note', 2000]]) {
    row[k] = String(req.body[k] ?? '').trim().slice(0, max);
    if (need && !row[k]) throw new Invalid('Name, phone, address, city and PIN code are needed.');
  }
  if (!/^\d{10}$/.test(row.phone)) throw new Invalid('Phone must be 10 digits.');
  await update('orders', req.order.id, row);
}));
orders.post('/:id/delete', async (req, res) => {
  const { id } = req.order;
  await tx(async () => {
    await fresh(req);
    if (!req.order.id) return; // already deleted
    if (!['cancelled', 'delivered'].includes(req.order.status)) for (const i of await itemsOf(id)) await takeStock(i, -i.qty);
    await batch([['DELETE FROM order_items WHERE order_id = ?', [id]], ['DELETE FROM orders WHERE id = ?', [id]]]);
  });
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
    await saveSettings(out);
    if (out.logo && out.logo !== old) await dropPhotos([old]);
    res.redirect(`/admin/settings/${req.params.group}?done=saved`);
  } catch (e) {
    await dropPhotos([fresh]);
    if (!(e instanceof Invalid)) throw e;
    settingsPage(req, res, { ...settings(), ...req.body }, e.message);
  }
});
