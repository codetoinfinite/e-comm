import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { hashPassword } from './lib.js';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(import.meta.dirname, 'data'));
export const UPLOADS = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOADS, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'store.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Money is stored in paise. price NULL = "price on request"; stock NULL = not tracked.
db.exec(`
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
`);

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

let cache;
export function settings() {
  return (cache ??= { ...DEFAULTS, ...Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value])) });
}
const putSetting = db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
export const saveSettings = db.transaction(obj => {
  for (const [k, v] of Object.entries(obj)) putSetting.run(k, v);
  cache = undefined;
});

db.transaction(() => {
  if (db.prepare("SELECT 1 FROM settings WHERE key = 'seeded'").get()) return;
  const cat = db.prepare('INSERT INTO categories (name, slug, image, sort) VALUES (?, ?, ?, ?)');
  const brand = db.prepare('INSERT INTO brands (name, slug, sort) VALUES (?, ?, ?)');
  const prod = db.prepare('INSERT INTO products (name, slug, category_id, brand_id, description, featured) VALUES (?, ?, ?, ?, ?, 1)');
  [['Toothpaste', 'Colgate'], ['Bath Soap', 'Lux'], ['Detergent Soap', 'Wheel'],
    ['Detergent Powder', 'Ariel'], ['Hair Dye', 'Garnier'], ['Face Wash', 'Ponds']].forEach(([c, b], i) => {
    const slug = c.toLowerCase().replace(' ', '-');
    const cid = cat.run(c, slug, `/img/${slug}.svg`, i + 1).lastInsertRowid;
    const bid = brand.run(b, b.toLowerCase(), i + 1).lastInsertRowid;
    prod.run(`${b} ${c}`, `${b.toLowerCase()}-${slug}`, cid, bid, `${b} ${c.toLowerCase()} at wholesale. Contact us for available pack sizes and today's rate.`);
  });
  db.prepare('INSERT INTO banners (title, body, image, btn_label, btn_link, sort) VALUES (?, ?, ?, ?, ?, 1)').run(
    'Everyday brands at wholesale, since 1980',
    'Toothpaste, soap, detergent, hair dye and face wash for shops and bulk buyers. Build your order here, then send it to us on WhatsApp.',
    '/img/shelf.svg', 'See all products', '/shop');
  const sec = db.prepare('INSERT INTO sections (type, title, body, btn_label, btn_link, sort) VALUES (?, ?, ?, ?, ?, ?)');
  sec.run('banners', 'Banners', '', '', '', 1);
  sec.run('categories', 'Shop by category', '', '', '', 2);
  sec.run('featured', 'Featured products', '', 'All products', '/shop', 3);
  sec.run('brands', 'Brands we stock', '', '', '', 4);
  sec.run('text', 'In Chokha Bazar since 1980', 'Murlidhar Assumal Delhiwala is a wholesale FMCG trader in Sindhi Commercial Market, Kalupur. Shopkeepers and bulk buyers can order here, on WhatsApp, or at the shop.', 'About us', '/p/about', 5);
  sec.run('contact', 'Visit or call us', '', '', '', 6);
  const page = db.prepare('INSERT INTO pages (title, slug, body, active, sort) VALUES (?, ?, ?, ?, ?)');
  page.run('About us', 'about', 'Murlidhar Assumal Delhiwala is a wholesale trader in FMCG, in business since 1980.\n\nOur shop is at 78-79, Sindhi Commercial Market, Chokha Bazar, Kalupur, Ahmedabad.\n\n## What we stock\n\n- Toothpaste\n- Bath soap\n- Detergent soap and powder\n- Hair dye\n- Face wash\n\nLooking for something you cannot see here? [Contact us](/contact) and ask.', 1, 1);
  page.run('How ordering works', 'ordering', '## Placing an order\n\n1. Add products to your cart. Some products have a minimum quantity.\n2. Enter your name, phone number and delivery address.\n3. Send the order to us on WhatsApp from the confirmation page.\n\n## Prices\n\nWhere a product says "Price on request", we confirm the rate with you before the order goes ahead.\n\n## Delivery and payment\n\nWe confirm delivery and payment with you after you place the order.', 1, 2);
  page.run('Privacy', 'privacy', 'When you place an order we store your name, phone number, address, GSTIN (if you give one) and the products you ordered. We use this to handle your order.\n\nThe website uses one cookie to remember your cart.\n\nTo ask what we hold about you, or to have it removed, [contact us](/contact).', 1, 3);
  page.run('Returns', 'returns', 'Write your returns policy here, then switch this page on and add it to the footer menu.', 0, 4);
  const menu = db.prepare('INSERT INTO menu (label, url, place, sort) VALUES (?, ?, ?, ?)');
  [['Home', '/'], ['Products', '/shop'], ['About', '/p/about'], ['Contact', '/contact']].forEach(([l, u], i) => menu.run(l, u, 'header', i + 1));
  [['How ordering works', '/p/ordering'], ['Privacy', '/p/privacy'], ['Contact', '/contact']].forEach(([l, u], i) => menu.run(l, u, 'footer', i + 5));
  putSetting.run('seeded', '1');
})();

if (!db.prepare('SELECT 1 FROM users').get()) {
  const pass = process.env.ADMIN_PASSWORD || randomBytes(9).toString('base64url');
  db.prepare('INSERT INTO users (username, pass) VALUES (?, ?)').run('admin', hashPassword(pass));
  if (!process.env.ADMIN_PASSWORD) console.log(`\n  Admin login created: admin / ${pass}\n  Change it in Admin > Account.\n`);
}
