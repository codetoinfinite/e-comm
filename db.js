import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { hashPassword } from './lib.js';

/* A Turso database when TURSO_DATABASE_URL is set (needed on Vercel), otherwise a file in DATA_DIR.
   Vercel may put its connection name, STORAGE, in front of both variables. */
const env = k => process.env[k] || process.env[`STORAGE_${k}`];
const remote = env('TURSO_DATABASE_URL');
if (!remote && process.env.VERCEL) throw new Error('No database. Connect a Turso database to this Vercel project so TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are set, then redeploy.');
export let client;
if (remote) {
  const { createClient } = await import('@libsql/client/http');
  client = createClient({ url: remote, authToken: env('TURSO_AUTH_TOKEN') });
} else {
  const dir = path.resolve(process.env.DATA_DIR || path.join(import.meta.dirname, 'data'));
  fs.mkdirSync(dir, { recursive: true });
  const { createClient } = await import('@libsql/client');
  client = createClient({ url: pathToFileURL(path.join(dir, 'store.db')).href });
  await client.execute('PRAGMA journal_mode = WAL');
}

/* Queries inside tx() join its transaction. Writes from this process wait their turn, so they never block each other. */
const current = new AsyncLocalStorage();
let queue = Promise.resolve();
const exclusive = fn => (current.getStore() ? fn() : (queue = queue.then(fn, fn)));
const on = () => current.getStore() ?? client;

export const all = async (sql, ...args) => (await on().execute({ sql, args })).rows;
export const get = async (sql, ...args) => (await all(sql, ...args))[0];
/** Run one write. Gives { rows, rowsAffected, lastInsertRowid }. */
export const run = (sql, ...args) => exclusive(() => on().execute({ sql, args }));
/** Run several writes, each [sql, args], in one trip: all or nothing. */
export const batch = stmts => exclusive(async () => (stmts.length ? on().batch(stmts.map(([sql, args = []]) => ({ sql, args })), 'write') : []));
export const tx = fn => exclusive(async () => {
  if (current.getStore()) return fn();
  const t = await client.transaction('write');
  try {
    const r = await current.run(t, fn);
    await t.commit();
    return r;
  } finally { t.close(); }
});
export async function insert(table, row) {
  const k = Object.keys(row);
  return Number((await run(`INSERT INTO ${table} (${k.join()}) VALUES (${k.map(() => '?').join()})`, ...Object.values(row))).lastInsertRowid);
}
export const update = (table, id, row) => run(`UPDATE ${table} SET ${Object.keys(row).map(k => `${k} = ?`).join()} WHERE id = ?`, ...Object.values(row), id);

// Money is stored in paise. price NULL = "price on request"; stock NULL = not tracked.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '',
  image TEXT, sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '',
  image TEXT, sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  brand_id INTEGER REFERENCES brands(id) ON DELETE SET NULL,
  pack TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
  features TEXT NOT NULL DEFAULT '', specs TEXT NOT NULL DEFAULT '', how_to TEXT NOT NULL DEFAULT '',
  price INTEGER, mrp INTEGER, stock INTEGER CHECK (stock IS NULL OR stock >= 0),
  min_qty INTEGER NOT NULL DEFAULT 1 CHECK (min_qty >= 1),
  featured INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS product_images (
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  file TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'new',
  name TEXT NOT NULL, phone TEXT NOT NULL, address TEXT NOT NULL, city TEXT NOT NULL, pincode TEXT NOT NULL,
  gstin TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', payment TEXT NOT NULL DEFAULT '',
  delivery INTEGER, admin_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  name TEXT NOT NULL, pack TEXT NOT NULL DEFAULT '', price INTEGER, qty INTEGER NOT NULL CHECK (qty > 0));
CREATE TABLE IF NOT EXISTS banners (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', image TEXT,
  btn_label TEXT NOT NULL DEFAULT '', btn_link TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sections (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', image TEXT,
  btn_label TEXT NOT NULL DEFAULT '', btn_link TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, body TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS menu (
  id INTEGER PRIMARY KEY, label TEXT NOT NULL, url TEXT NOT NULL, place TEXT NOT NULL DEFAULT 'header',
  sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, pass TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS product_images_p ON product_images(product_id);
CREATE INDEX IF NOT EXISTS order_items_o ON order_items(order_id);
CREATE TABLE IF NOT EXISTS photos (file TEXT PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS hits (key TEXT PRIMARY KEY, n INTEGER NOT NULL, expires INTEGER NOT NULL);
`;

export const DEFAULTS = {
  name: 'Murlidhar Assumal', tagline: 'Wholesale Trader in FMCG', logo: '/img/logo.png',
  contact_person: 'Jeetu Lakhani', phone: '+91 78620 39119', whatsapp: '+91 98981 43281',
  email: 'murlidhar.assumal@gmail.com',
  address: '78-79, Sindhi Comm. Market,\nChokha Bazar, Kalupur,\nAhmedabad 380002',
  map_link: 'https://www.google.com/maps/search/?api=1&query=Murlidhar+Assumal+Sindhi+Commercial+Market+Chokha+Bazar+Kalupur+Ahmedabad+380002',
  hours: '', facebook: 'https://facebook.com/murlidharassumal', instagram: '', gstin: '24ABHPL2857N1Z9',
  color_accent: '#F37021', color_button: '#B4460A', color_bg: '#FFFFFF', color_soft: '#FBF6F1', color_text: '#2B2623',
  announcement: '', footer_text: 'FMCG wholesale from Kalupur, Ahmedabad since 1980.',
  meta_title: 'Murlidhar Assumal | FMCG wholesale, Ahmedabad',
  meta_description: 'Wholesale toothpaste, soap, detergent, hair dye and face wash from Chokha Bazar, Kalupur, Ahmedabad. Since 1980.',
  show_prices: '1', accept_orders: '1', closed_message: 'We are not taking online orders right now. Please call or WhatsApp us.',
  delivery_charge: '', free_above: '', min_order: '', payments: 'Cash on delivery\nUPI on delivery', low_stock: '10',
  custom_css: '',
};

/* Every request reloads the settings, because another server instance may have changed them. */
let cache = DEFAULTS;
export const settings = () => cache;
export async function loadSettings() {
  cache = { ...DEFAULTS, ...Object.fromEntries((await all('SELECT key, value FROM settings')).map(r => [r.key, r.value])) };
}
const PUT = 'INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';
export async function saveSettings(obj) {
  await batch(Object.entries(obj).map(e => [PUT, e]));
  await loadSettings();
}

/** Counts attempts for express-rate-limit in the database, so all server instances share one count. */
export class HitStore {
  localKeys = false;
  constructor(name) { this.prefix = `${name}:`; }
  init({ windowMs }) { this.windowMs = windowMs; }
  key(k) { return this.prefix + createHash('sha256').update(k).digest('hex'); }
  async increment(k) {
    const now = Date.now();
    const [, r] = await batch([['DELETE FROM hits WHERE expires < ?', [now]],
      ['INSERT INTO hits VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n, expires', [this.key(k), now + this.windowMs]]]);
    return { totalHits: r.rows[0].n, resetTime: new Date(r.rows[0].expires) };
  }
  async decrement(k) { await run('UPDATE hits SET n = n - 1 WHERE key = ? AND n > 0', this.key(k)); }
  async resetKey(k) { await run('DELETE FROM hits WHERE key = ?', this.key(k)); }
}

function seed() {
  const s = [], add = (table, cols, ...rows) => rows.forEach(r => s.push([`INSERT INTO ${table} (${cols}) VALUES (${r.map(() => '?').join()})`, r]));
  [['Toothpaste', 'Colgate'], ['Bath Soap', 'Lux'], ['Detergent Soap', 'Wheel'],
    ['Detergent Powder', 'Ariel'], ['Hair Dye', 'Garnier'], ['Face Wash', 'Ponds']].forEach(([c, b], i) => {
    const slug = c.toLowerCase().replace(' ', '-'), id = i + 1;
    add('categories', 'id, name, slug, image, sort', [id, c, slug, `/img/${slug}.svg`, id]);
    add('brands', 'id, name, slug, sort', [id, b, b.toLowerCase(), id]);
    add('products', 'name, slug, category_id, brand_id, description, featured',
      [`${b} ${c}`, `${b.toLowerCase()}-${slug}`, id, id, `${b} ${c.toLowerCase()} at wholesale. Contact us for available pack sizes and today's rate.`, 1]);
  });
  add('banners', 'title, body, image, btn_label, btn_link, sort', [
    'Everyday brands at wholesale, since 1980',
    'Toothpaste, soap, detergent, hair dye and face wash for shops and bulk buyers. Build your order here, then send it to us on WhatsApp.',
    '/img/shelf.svg', 'See all products', '/shop', 1]);
  const sec = (...r) => add('sections', 'type, title, body, btn_label, btn_link, sort', r);
  sec('banners', 'Banners', '', '', '', 1);
  sec('categories', 'Shop by category', '', '', '', 2);
  sec('featured', 'Featured products', '', 'All products', '/shop', 3);
  sec('brands', 'Brands we stock', '', '', '', 4);
  sec('text', 'In Chokha Bazar since 1980', 'Murlidhar Assumal Delhiwala is a wholesale FMCG trader in Sindhi Commercial Market, Kalupur. Shopkeepers and bulk buyers can order here, on WhatsApp, or at the shop.', 'About us', '/p/about', 5);
  sec('contact', 'Visit or call us', '', '', '', 6);
  const page = (...r) => add('pages', 'title, slug, body, active, sort', r);
  page('About us', 'about', 'Murlidhar Assumal Delhiwala is a wholesale trader in FMCG, in business since 1980.\n\nOur shop is at 78-79, Sindhi Commercial Market, Chokha Bazar, Kalupur, Ahmedabad.\n\n## What we stock\n\n- Toothpaste\n- Bath soap\n- Detergent soap and powder\n- Hair dye\n- Face wash\n\nLooking for something you cannot see here? [Contact us](/contact) and ask.', 1, 1);
  page('How ordering works', 'ordering', '## Placing an order\n\n1. Add products to your cart. Some products have a minimum quantity.\n2. Enter your name, phone number and delivery address.\n3. Send the order to us on WhatsApp from the confirmation page.\n\n## Prices\n\nWhere a product says "Price on request", we confirm the rate with you before the order goes ahead.\n\n## Delivery and payment\n\nWe confirm delivery and payment with you after you place the order.', 1, 2);
  page('Privacy', 'privacy', 'When you place an order we store your name, phone number, address, GSTIN (if you give one) and the products you ordered. We use this to handle your order.\n\nThe website uses one cookie to remember your cart.\n\nTo ask what we hold about you, or to have it removed, [contact us](/contact).', 1, 3);
  page('Returns', 'returns', 'Write your returns policy here, then switch this page on and add it to the footer menu.', 0, 4);
  const menu = (...r) => add('menu', 'label, url, place, sort', r);
  [['Home', '/'], ['Products', '/shop'], ['About', '/p/about'], ['Contact', '/contact']].forEach(([l, u], i) => menu(l, u, 'header', i + 1));
  [['How ordering works', '/p/ordering'], ['Privacy', '/p/privacy'], ['Contact', '/contact']].forEach(([l, u], i) => menu(l, u, 'footer', i + 5));
  add('settings', 'key, value', ['seeded', '1']);
  return s;
}

/** Photos and retail prices (in paise) for the starter products. Runs once, and skips any product the owner has already changed. */
function demoDetails() {
  const untouched = "slug = ? AND lower(replace(name, ' ', '-')) = slug AND description LIKE '%Contact us for available pack sizes%' AND price IS NULL AND mrp IS NULL AND pack = '' AND NOT EXISTS (SELECT 1 FROM product_images i WHERE i.product_id = products.id)";
  return [
    ['colgate-toothpaste', 'Colgate Active Salt Toothpaste', '200 g', 13500, 14200, 'colgate-active-salt', 'Anticavity toothpaste with salt, for healthy teeth and gums.'],
    ['lux-bath-soap', 'Lux Even-Toned Glow Rose Soap', '100 g', 3600, null, 'lux-rose', 'Rose bath soap with vitamin C and E.'],
    ['wheel-detergent-soap', 'Active Wheel 2 in 1 Detergent Bar', '190 g', 1000, null, 'wheel-bar', 'Detergent bar for washing clothes by hand.'],
    ['ariel-detergent-powder', 'Ariel Complete Detergent Powder', '1 kg + 500 g free', 33000, 34200, 'ariel-complete', 'Detergent powder for semi-automatic machines and hand wash.'],
    ['garnier-hair-dye', 'Garnier Color Naturals, 1 Natural Black', '70 ml + 60 g', 22900, null, 'garnier-natural-black', 'Permanent hair colour cream with no ammonia. Do an allergy test before use, as the pack says, and follow the leaflet in the pack.'],
    ['ponds-face-wash', "Pond's Bright Beauty Face Wash", '100 g', 15050, 17500, 'ponds-bright-beauty', 'Anti-dullness face wash with niacinamide (vitamin B3).'],
  ].flatMap(([slug, name, pack, price, mrp, photo, text]) => [
    [`UPDATE products SET name = ?, pack = ?, price = ?, mrp = ?, description = ? WHERE ${untouched}`, [name, pack, price, mrp, text, slug]],
    ['INSERT INTO product_images (product_id, file, sort) SELECT id, ?, 1 FROM products p WHERE slug = ? AND name = ? AND price = ? AND NOT EXISTS (SELECT 1 FROM product_images i WHERE i.product_id = p.id)', [`/img/products/${photo}.webp`, slug, name, price]],
  ]).concat([["INSERT OR IGNORE INTO settings VALUES ('demo_details', '1')", []]]);
}

/** Features, specifications and directions for the starter products, from their packs and the makers' websites. Skips any product the owner has already filled in. */
function demoInfo() {
  return [
    ['colgate-toothpaste', 'Colgate Active Salt Toothpaste', 'Anticavity toothpaste with salt, for healthy teeth and gums.',
      'Colgate Active Salt is an everyday anticavity toothpaste made with salt, a familiar ingredient in Indian oral care. It cleans teeth and helps keep gums healthy.\n\nThe 200 g carton is a family size.',
      ['Made with active salt', 'Anticavity toothpaste with fluoride', 'For healthy teeth and gums', 'Family-size 200 g pack'],
      ['Variant: Active Salt', 'Form: Paste', 'Contains fluoride: Yes', 'Used for: Daily brushing', 'Maker: Colgate-Palmolive (India)'],
      ['Put a pea-sized amount on a toothbrush.', 'Brush all your teeth thoroughly, at least twice a day.', 'Spit out and rinse. Do not swallow.', 'Help young children to brush, and follow the age advice on the pack.']],
    ['lux-bath-soap', 'Lux Even-Toned Glow Rose Soap', 'Rose bath soap with vitamin C and E.',
      'Lux Even-Toned Glow is a rose-scented bath soap with vitamin C and vitamin E, from the Lux Advanced range. It is made for daily bathing.',
      ['Rose fragrance', 'With vitamin C and vitamin E', 'From the Lux Advanced range', 'For everyday bathing'],
      ['Variant: Even-Toned Glow, Rose', 'Form: Bar', 'Fragrance: Rose', 'Used for: Body', 'Maker: Hindustan Unilever'],
      ['Wet your skin and the soap.', 'Work up a lather and spread it over your body.', 'Rinse well with water.', 'Keep the soap dry between uses so it lasts longer.']],
    ['wheel-detergent-soap', 'Active Wheel 2 in 1 Detergent Bar', 'Detergent bar for washing clothes by hand.',
      'Active Wheel 2 in 1 is a low-priced detergent bar for washing clothes by hand. The green pack has a lemon and jasmine fragrance.',
      ['For washing clothes by hand', 'Lemon and jasmine fragrance', 'Rubs straight onto collars, cuffs and stains', 'Low price per bar'],
      ['Variant: 2 in 1, green pack', 'Form: Bar', 'Fragrance: Lemon and jasmine', 'Used for: Hand wash', 'Maker: Hindustan Unilever'],
      ['Wet the clothes and the bar.', 'Rub the bar on the cloth, with more on collars, cuffs and stains.', 'Scrub by hand or with a brush.', 'Rinse in clean water until the foam is gone.']],
    ['ariel-detergent-powder', 'Ariel Complete Detergent Powder', 'Detergent powder for semi-automatic machines and hand wash.',
      'Ariel Complete is a detergent powder for semi-automatic washing machines and hand washing. It is made to remove tough stains and keep colours bright.\n\nThis is an offer pack: 1 kg with 500 g free, 1.5 kg in all.',
      ['For semi-automatic machines and hand wash', 'Made to remove tough stains', 'Helps keep colours bright', '500 g free with 1 kg'],
      ['Variant: Complete', 'Form: Powder', 'Total weight: 1.5 kg', 'Used for: Semi-automatic machine, hand wash', 'Maker: Procter & Gamble'],
      ['Semi-automatic machine: 2 scoops for a normal load, 3 for a heavy load.', 'Hand wash: 1 scoop for a normal load, 1½ for a heavy load.', 'Dissolve the powder in water, then add the clothes.', 'Check the care label on each garment, and rinse well.']],
    ['garnier-hair-dye', 'Garnier Color Naturals, 1 Natural Black', 'Permanent hair colour cream with no ammonia. Do an allergy test before use, as the pack says, and follow the leaflet in the pack.',
      'Garnier Color Naturals is a permanent hair colour cream with no ammonia, in shade 1, Natural Black. The pack states 100% grey coverage and up to 10 weeks of intense colour.\n\n**Important:** hair colour can cause an allergic reaction. Do the allergy test 24 hours before each use, as the pack says, and follow the leaflet inside.',
      ['No ammonia', '100% grey coverage', 'Up to 10 weeks of intense colour', 'With natural oils', 'Vegan formula'],
      ['Shade: 1 Natural Black', 'Form: Cream', 'Colour type: Permanent', 'Ammonia: No', 'Range: Color Naturals Crème Riche', "Maker: L'Oréal India (Garnier)"],
      ['Do the allergy test 24 hours before, and stop if your skin reacts.', 'Wear the gloves. Mix equal parts of developer and colour cream in a non-metal bowl.', 'Apply to dry hair, and leave it on for the time given in the leaflet.', 'Rinse until the water runs clear. Keep it away from your eyes, and do not use it on eyebrows or eyelashes.']],
    ['ponds-face-wash', "Pond's Bright Beauty Face Wash", 'Anti-dullness face wash with niacinamide (vitamin B3).',
      "Pond's Bright Beauty is an anti-dullness face wash with niacinamide, also called vitamin B3. It lifts away dirt and dead skin cells for a fresher, brighter look.",
      ['With niacinamide (vitamin B3)', 'Anti-dullness face wash', 'Helps remove dead skin cells', 'For use morning and night'],
      ['Variant: Bright Beauty, Anti-Dullness', 'Form: Face wash', 'Key ingredient: Niacinamide (vitamin B3)', 'Used for: Face', 'Maker: Hindustan Unilever'],
      ['Wet your face.', 'Work a small amount into a lather in your palms.', 'Massage gently over your face, avoiding your eyes.', 'Rinse well and pat dry. Use morning and night.']],
  ].map(([slug, name, old, text, ...lists]) => [
    "UPDATE products SET description = CASE description WHEN ? THEN ? ELSE description END, features = ?, specs = ?, how_to = ? WHERE slug = ? AND name = ? AND features = '' AND specs = '' AND how_to = ''",
    [old, text, ...lists.map(l => l.join('\n')), slug, name],
  ]).concat([["INSERT OR IGNORE INTO settings VALUES ('demo_info', '1')", []]]);
}

await client.batch(SCHEMA.split(';\n').map(x => x.trim()).filter(Boolean), 'write');
// Databases made before these columns existed. Another instance may add them at the same moment.
const columns = (await all('PRAGMA table_info(products)')).map(c => c.name);
for (const c of ['features', 'specs', 'how_to']) {
  if (!columns.includes(c)) await run(`ALTER TABLE products ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`).catch(e => { if (!/duplicate column/i.test(e.message)) throw e; });
}
const ready = () => get("SELECT (SELECT count(*) FROM settings WHERE key = 'seeded') seeded, (SELECT count(*) FROM users) users");
const first = await ready();
if (!first.seeded || !first.users) await tx(async () => {
  const now = await ready(); // another instance may have just done this
  if (!now.seeded) await batch(seed());
  if (now.users) return;
  const pass = process.env.ADMIN_PASSWORD || randomBytes(9).toString('base64url');
  await insert('users', { username: 'admin', pass: hashPassword(pass) });
  if (!process.env.ADMIN_PASSWORD) console.log(`\n  Admin login created: admin / ${pass}\n  Change it in Admin > Account.\n`);
});
if (!await get("SELECT 1 FROM settings WHERE key = 'demo_details'")) await batch(demoDetails());
if (!await get("SELECT 1 FROM settings WHERE key = 'demo_info'")) await batch(demoInfo());
await loadSettings();
