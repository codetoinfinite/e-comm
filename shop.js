import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { HitStore, all, batch, get, insert, settings, tx } from './db.js';
import { Invalid, digits, money, parseCount, parseMoney, token, totals, waLink } from './lib.js';

export const shop = Router();

const PRODUCT = `SELECT p.*, c.name category, c.slug category_slug, b.name brand, b.slug brand_slug,
  COALESCE((SELECT file FROM product_images i WHERE i.product_id = p.id ORDER BY sort, id LIMIT 1), c.image) image
  FROM products p LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN brands b ON b.id = p.brand_id
  WHERE p.active = 1 AND COALESCE(c.active, 1) = 1 AND COALESCE(b.active, 1) = 1`;
// Hiding prices in settings turns every product into "price on request", including in saved orders.
const visible = p => (settings().show_prices ? p : { ...p, price: null, mrp: null });
const products = async (where = '', args = [], tail = 'ORDER BY p.name') => (await all(`${PRODUCT} ${where} ${tail}`, ...args)).map(visible);

const cats = () => all(`SELECT c.*, (SELECT group_concat(name, ', ') FROM (SELECT DISTINCT b.name FROM products p JOIN brands b ON b.id = p.brand_id
  WHERE p.category_id = c.id AND p.active = 1 AND b.active = 1 ORDER BY b.sort)) brands FROM categories c WHERE active = 1 ORDER BY sort, id`);
const brands = () => all('SELECT * FROM brands WHERE active = 1 ORDER BY sort, id');

/* ---------- cart: one cookie, "productId:qty.productId:qty" ---------- */
function readCart(req) {
  const cart = new Map();
  for (const part of (req.cookies.cart || '').split('.').slice(0, 100)) {
    const m = part.match(/^(\d{1,9}):(\d{1,5})$/);
    if (m && +m[2] > 0) cart.set(+m[1], +m[2]);
  }
  return cart;
}
function writeCart(req, res, cart) {
  res.cookie('cart', [...cart].map(([id, q]) => `${id}:${q}`).join('.'), {
    httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 30 * 864e5, encode: String,
  });
}
async function cartLines(req) {
  const cart = readCart(req);
  if (!cart.size) return [];
  const ids = [...cart.keys()];
  return (await products(`AND p.id IN (${ids.map(() => '?').join()})`, ids)).map(p => ({ ...p, qty: cart.get(p.id) }));
}
const problem = l => (l.stock === 0 ? 'Out of stock. Please remove it.'
  : l.stock != null && l.qty > l.stock ? `Only ${l.stock} in stock.`
  : l.qty < l.min_qty ? `Minimum quantity is ${l.min_qty}.` : '');
function deliveryFor(subtotal, unpriced) {
  const s = settings(), charge = parseMoney(s.delivery_charge), free = parseMoney(s.free_above);
  if (charge == null) return null;
  return free != null && !unpriced && subtotal >= free ? 0 : charge;
}
function summary(lines) {
  const t = totals(lines, null);
  const delivery = deliveryFor(t.subtotal, t.unpriced);
  return { ...t, delivery, total: t.subtotal + (delivery ?? 0) };
}

shop.use(async (req, res, next) => {
  const menu = await all('SELECT * FROM menu WHERE active = 1 ORDER BY sort, id');
  Object.assign(res.locals, {
    headerMenu: menu.filter(m => m.place === 'header'), footerMenu: menu.filter(m => m.place === 'footer'),
    cartCount: readCart(req).size, q: '',
  });
  next();
});

shop.get('/', async (req, res) => {
  const s = settings();
  const [sections, C, B, banners, featured] = await Promise.all([
    all('SELECT * FROM sections WHERE active = 1 ORDER BY sort, id'), cats(), brands(),
    all('SELECT * FROM banners WHERE active = 1 ORDER BY sort, id'),
    products('AND p.featured = 1', [], 'ORDER BY p.id DESC LIMIT 12'),
  ]);
  res.render('home', { title: s.meta_title, description: s.meta_description, sections, cats: C, brands: B, banners, featured });
});

const SORTS = { name: 'p.name', new: 'p.id DESC', low: 'p.price IS NULL, p.price', high: 'p.price IS NULL, p.price DESC' };
const PER = 24;
shop.get('/shop', async (req, res) => {
  const str = k => (typeof req.query[k] === 'string' ? req.query[k].trim().slice(0, 80) : '');
  const f = { q: str('q'), category: str('category'), brand: str('brand'), sort: Object.hasOwn(SORTS, str('sort')) ? str('sort') : 'name' };
  let where = '';
  const args = [];
  for (const word of f.q.split(/\s+/).filter(Boolean)) {
    where += " AND (p.name || ' ' || p.pack || ' ' || p.description || ' ' || COALESCE(c.name, '') || ' ' || COALESCE(b.name, '')) LIKE ? ESCAPE '\\'";
    args.push(`%${word.replace(/[\\%_]/g, '\\$&')}%`);
  }
  if (f.category) { where += ' AND c.slug = ?'; args.push(f.category); }
  if (f.brand) { where += ' AND b.slug = ?'; args.push(f.brand); }
  const [found, C, B] = await Promise.all([products(where, args, `ORDER BY ${SORTS[f.sort]}, p.id`), cats(), brands()]);
  const pages = Math.max(1, Math.ceil(found.length / PER));
  const n = Math.min(pages, Math.max(1, parseInt(str('page')) || 1));
  const heading = C.find(c => c.slug === f.category)?.name || B.find(b => b.slug === f.brand)?.name || (f.q ? `Results for “${f.q}”` : 'All products');
  res.render('shop', {
    title: heading, f, q: f.q, heading, cats: C, brands: B, count: found.length, list: found.slice((n - 1) * PER, n * PER), pages, n,
    url: over => `/shop?${new URLSearchParams(Object.entries({ ...f, ...over }).filter(([k, v]) => v && !(k === 'sort' && v === 'name')))}`,
  });
});

shop.get('/product/:slug', async (req, res, next) => {
  const [p] = await products('AND p.slug = ?', [req.params.slug]);
  if (!p) return next();
  const [photos, related] = await Promise.all([
    all('SELECT file FROM product_images WHERE product_id = ? ORDER BY sort, id', p.id),
    products('AND p.id <> ? AND (p.category_id = ? OR p.brand_id = ?)', [p.id, p.category_id, p.brand_id], 'ORDER BY p.featured DESC, p.name LIMIT 4'),
  ]);
  res.render('product', {
    title: p.name, description: p.description.slice(0, 160), p, images: photos.length ? photos.map(i => i.file) : [p.image], related,
  });
});

shop.get('/p/:slug', async (req, res, next) => {
  const pg = await get('SELECT * FROM pages WHERE slug = ? AND active = 1', req.params.slug);
  if (!pg) return next();
  res.render('page', { title: pg.title, pg });
});
shop.get('/contact', (req, res) => res.render('contact', { title: 'Contact' }));

shop.get('/cart', async (req, res) => {
  const lines = (await cartLines(req)).map(l => ({ ...l, problem: problem(l) }));
  const sum = summary(lines);
  res.render('cart', { title: 'Your cart', lines, sum, block: checkoutBlock(lines, sum) });
});
shop.post('/cart/add', async (req, res) => {
  const [p] = await products('AND p.id = ?', [Number(req.body.id) || 0]);
  if (!p) throw new Invalid('That product is no longer available.');
  const cart = readCart(req);
  const had = cart.get(p.id) || 0;
  let qty = had + (parseCount(req.body.qty, 'Quantity', { min: 1 }) ?? p.min_qty);
  qty = Math.min(99999, Math.max(qty, p.min_qty), p.stock ?? 99999);
  if (qty < 1) throw new Invalid('This product is out of stock.');
  cart.set(p.id, qty);
  writeCart(req, res, cart);
  if (req.get('accept') === 'application/json') return res.json({ count: cart.size, message: `${p.name}: ${qty} in cart` });
  res.redirect('/cart');
});
shop.post('/cart/update', (req, res) => {
  const cart = readCart(req);
  for (const id of [...cart.keys()]) {
    if (req.body.remove === String(id)) { cart.delete(id); continue; }
    const v = req.body[`qty_${id}`];
    if (v === undefined) continue;
    const q = Math.min(99999, parseCount(v, 'Quantity') ?? 0);
    q ? cart.set(id, q) : cart.delete(id);
  }
  writeCart(req, res, cart);
  res.redirect('/cart');
});

/* ---------- checkout ---------- */
const payments = () => settings().payments.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
function checkoutBlock(lines, sum) {
  const s = settings();
  if (!s.accept_orders) return s.closed_message || 'We are not taking online orders right now.';
  const min = parseMoney(s.min_order);
  if (min != null && !sum.unpriced && sum.subtotal < min) return `The minimum order is ${money(min)}. Please add ${money(min - sum.subtotal)} more.`;
  return lines.some(problem) ? 'Some quantities in your cart need changing before you can order.' : '';
}
const checkoutPage = async (req, res, form, errors) => {
  const lines = await cartLines(req);
  if (!lines.length) return res.redirect('/cart');
  const sum = summary(lines);
  if (checkoutBlock(lines, sum)) return res.redirect('/cart');
  res.status(Object.keys(errors).length ? 400 : 200).render('checkout', { title: 'Checkout', lines, sum, form, errors, payments: payments() });
};
shop.get('/checkout', (req, res) => checkoutPage(req, res, { city: 'Ahmedabad' }, {}));

const placeOrder = (c, lines, delivery) => tx(async () => {
  const tok = token(), counted = lines.filter(l => l.stock != null);
  const taken = await batch(counted.map(l => ['UPDATE products SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL AND stock >= ?', [l.qty, l.id, l.qty]]));
  const short = counted.find((l, i) => !taken[i].rowsAffected);
  if (short) throw new Invalid(`${short.name} has just gone out of stock. Please check your cart.`);
  const id = await insert('orders', { ...c, token: tok, delivery });
  await batch(lines.map(l => ['INSERT INTO order_items (order_id, product_id, name, pack, price, qty) VALUES (?, ?, ?, ?, ?, ?)', [id, l.id, l.name, l.pack, l.price, l.qty]]));
  return tok;
});

shop.post('/checkout', rateLimit({ windowMs: 3600e3, limit: 20, store: new HitStore('order'), message: 'Too many orders from this connection. Please call us instead.' }), async (req, res) => {
  const v = (k, max) => String(req.body[k] ?? '').trim().slice(0, max);
  const c = {
    name: v('name', 100), phone: digits(v('phone', 20)).replace(/^(91|0)(?=\d{10}$)/, ''), address: v('address', 400), city: v('city', 60),
    pincode: v('pincode', 6), gstin: v('gstin', 15).toUpperCase(), note: v('note', 500), payment: v('payment', 60),
  };
  const errors = {};
  if (c.name.length < 2) errors.name = 'Enter your name.';
  if (!/^[6-9]\d{9}$/.test(c.phone)) errors.phone = 'Enter a 10-digit mobile number.';
  if (c.address.length < 8) errors.address = 'Enter your full delivery address.';
  if (!c.city) errors.city = 'Enter your city.';
  if (!/^[1-9]\d{5}$/.test(c.pincode)) errors.pincode = 'Enter a 6-digit PIN code.';
  if (c.gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(c.gstin)) errors.gstin = 'This GSTIN does not look right. Check it, or leave it empty.';
  if (payments().length && !payments().includes(c.payment)) errors.payment = 'Choose how you will pay.';
  const lines = await cartLines(req), sum = summary(lines);
  if (Object.keys(errors).length || !lines.length || checkoutBlock(lines, sum)) return checkoutPage(req, res, { ...c, phone: v('phone', 20) }, errors);
  const tok = await placeOrder(c, lines, sum.delivery);
  writeCart(req, res, new Map());
  res.redirect(`/order/${tok}`);
});

shop.get('/order/:token', async (req, res, next) => {
  const o = await get('SELECT * FROM orders WHERE token = ?', req.params.token);
  if (!o) return next();
  const items = await all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', o.id);
  const t = totals(items, o.delivery);
  const text = [`Order MA-${1000 + o.id}`, '', ...items.map(i => `${i.qty} x ${i.name}${i.pack ? ` (${i.pack})` : ''}: ${i.price == null ? 'rate?' : money(i.price * i.qty)}`), '',
    ...(t.subtotal ? [`Total${t.unpriced ? ' (priced items)' : ''}: ${money(t.total)}`] : []),
    `${o.name}, ${o.phone}`, `${o.address}, ${o.city} ${o.pincode}`, ...(o.gstin ? [`GSTIN ${o.gstin}`] : []), ...(o.note ? [`Note: ${o.note}`] : [])].join('\n');
  res.set('X-Robots-Tag', 'noindex').render('order', { title: `Order MA-${1000 + o.id}`, o, items, t, wa: waLink(settings().whatsapp, text) });
});

shop.get('/robots.txt', (req, res) => res.type('text').send(`User-agent: *\nDisallow: /admin\nDisallow: /cart\nDisallow: /checkout\nDisallow: /order/\nSitemap: ${req.protocol}://${req.host}/sitemap.xml\n`));
shop.get('/sitemap.xml', async (req, res) => {
  const base = `${req.protocol}://${req.host}`;
  const urls = ['/', '/shop', '/contact', ...(await products()).map(p => `/product/${p.slug}`), ...(await all('SELECT slug FROM pages WHERE active = 1')).map(p => `/p/${p.slug}`)];
  res.type('xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(u => `<url><loc>${base}${u}</loc></url>`).join('')}</urlset>`);
});
