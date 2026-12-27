import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-'));
process.env.ADMIN_PASSWORD = 'test-password-1';
const { app } = await import('../server.js');
const { all, client: conn, get, run, saveSettings } = await import('../db.js');
const { rich, safeUrl } = await import('../lib.js');
const server = app.listen(0);
await new Promise(r => server.once('listening', r));
const base = `http://localhost:${server.address().port}`;
test.after(() => { server.close(); conn.close(); fs.rmSync(process.env.DATA_DIR, { recursive: true }); });

function client() {
  const jar = {};
  return async (url, body, headers = {}) => {
    const r = await fetch(base + url, {
      method: body ? 'POST' : 'GET', redirect: 'manual',
      body: body && !(body instanceof FormData) ? new URLSearchParams(body) : body,
      headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(body ? { origin: base } : {}), ...headers },
    });
    for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split(/=(.*)/); jar[k] = v; }
    return { status: r.status, to: r.headers.get('location'), type: r.headers.get('content-type'), buf: Buffer.from(await r.arrayBuffer()), get text() { return this.buf.toString(); } };
  };
}
const fd = o => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.append(k, v); return f; };
const buyer = { name: 'Test Shop', phone: '+91 98765 43210', address: '1 Test Road, Kalupur', city: 'Ahmedabad', pincode: '380002', payment: 'Cash on delivery' };
const stock = async id => (await get('SELECT stock FROM products WHERE id = ?', id)).stock;
const web = client(), adm = client();

test('every public page renders', async () => {
  for (const u of ['/', '/shop', '/shop?category=toothpaste&sort=low', '/shop?q=lux', '/shop?q=%25', '/product/lux-bath-soap', '/p/about', '/contact', '/cart', '/sitemap.xml', '/robots.txt', '/theme.css'])
    assert.equal((await web(u)).status, 200, u);
  for (const u of ['/nope', '/p/returns', '/product/x', '/order/x']) assert.equal((await web(u)).status, 404, u);
});
test('admin needs a login, and posts from other sites are refused', async () => {
  for (const u of ['/admin', '/admin/products', '/admin/orders', '/admin/backup', '/admin/settings/look']) assert.equal((await web(u)).to, '/admin/login', u);
  assert.equal((await web('/admin/products/1/delete', { a: 1 })).to, '/admin/login');
  assert.equal((await web('/cart/add', { id: 1 }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await adm('/admin/login', { username: 'admin', password: 'no' })).status, 401);
  assert.equal((await adm('/admin/login', { username: 'admin', password: 'test-password-1' })).to, '/admin');
});
test('every admin page renders', async () => {
  for (const u of ['', '/orders', '/account', ...['business', 'look', 'selling', 'texts'].map(g => `/settings/${g}`), ...['products', 'categories', 'brands', 'sections', 'banners', 'pages', 'menu'].flatMap(k => [`/${k}`, `/${k}/new`, `/${k}/1`])])
    assert.equal((await adm('/admin' + u)).status, 200, u);
});
test('create, edit, hide, reorder and delete works for each content type', async () => {
  const make = { categories: { name: 'Zed', active: 1 }, brands: { name: 'Zed', active: 1 }, sections: { type: 'text', title: 'Zed', active: 1 }, banners: { title: 'Zed', active: 1 }, pages: { title: 'Zed', active: 1 }, menu: { label: 'Zed', url: '/p/zed', place: 'header', active: 1 } };
  for (const [k, data] of Object.entries(make)) {
    assert.match((await adm(`/admin/${k}`, fd(data))).to, /done=added/, k);
    const last = () => get(`SELECT * FROM ${k} ORDER BY id DESC LIMIT 1`);
    const { id, sort } = await last();
    const label = 'name' in data ? 'name' : 'label' in data ? 'label' : 'title';
    await adm(`/admin/${k}/${id}`, fd({ ...data, [label]: 'Zed two' }));
    assert.equal((await last())[label], 'Zed two');
    assert.match((await web('/')).text, /./);
    await adm(`/admin/${k}/${id}/move`, { dir: 'up' });
    assert.ok((await last()).sort < sort || k === 'menu', k);
    await adm(`/admin/${k}/${id}/toggle`, { x: 1 });
    assert.equal((await last()).active, 0);
    await adm(`/admin/${k}/${id}/delete`, { x: 1 });
    assert.notEqual((await last())?.id, id);
  }
  assert.equal((await adm('/admin/menu', fd({ label: 'x', url: 'javascript:alert(1)', place: 'header' }))).status, 400);
});
test('starter products have a photo and a price', async () => {
  const list = await all('SELECT p.slug, p.price, i.file FROM products p LEFT JOIN product_images i ON i.product_id = p.id');
  assert.equal(list.length, 6);
  for (const p of list) {
    assert.ok(p.price > 0, p.slug);
    assert.equal((await web(p.file)).status, 200, p.file);
    const page = (await web(`/product/${p.slug}`)).text;
    for (const t of ['class="zoom"', 'Features</h2>', 'Specifications</h2>', 'How to use</h2>', 'Description</h2>', '<dt>Maker</dt>']) assert.ok(page.includes(t), `${p.slug}: ${t}`);
  }
});
test('product: photos, prices, copy, delete', async () => {
  const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#f00' } }).png().toBuffer();
  const f = fd({ name: 'Soap <b>', category_id: 2, brand_id: 2, price: '1,200.50', mrp: '1500', stock: 20, min_qty: 5, active: 1, features: 'Mild\n<i>x</i>', specs: 'Ratio: 1:2', how_to: 'Rub' });
  f.append('photos', new Blob([png]), 'a.png'); f.append('photos', new Blob([png]), 'b.png');
  assert.match((await adm('/admin/products', f)).to, /added/);
  const p = await get('SELECT * FROM products ORDER BY id DESC');
  assert.deepEqual([p.price, p.stock, p.min_qty, p.slug], [120050, 20, 5, 'soap-b']);
  const ph = await all('SELECT * FROM product_images WHERE product_id = ?', p.id);
  assert.equal((await web(`/uploads/${ph[0].file}`)).type, 'image/webp');
  assert.match((await web('/product/soap-b')).text, /Soap &lt;b&gt;[\s\S]*<li>Mild<\/li><li>&lt;i&gt;x[\s\S]*<dt>Ratio<\/dt><dd>1:2</);
  await adm(`/admin/products/${p.id}`, fd({ name: 'Soap', price: 1200, stock: 20, min_qty: 5, active: 1, photo_main: ph[1].id, photo_remove: ph[0].id }));
  assert.deepEqual((await all('SELECT file FROM product_images WHERE product_id = ?', p.id)).map(x => x.file), [ph[1].file]);
  assert.match((await adm(`/admin/products/${p.id}/copy`, { x: 1 })).to, /copied/);
  const c = await get('SELECT * FROM products ORDER BY id DESC');
  await adm(`/admin/products/${c.id}/delete`, { x: 1 });
  assert.equal((await web(`/uploads/${ph[1].file}`)).status, 200, 'deleting a copy keeps the original photo');
  const bad = fd({ name: 'Bad', min_qty: 1 }); bad.append('photos', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>']), 'x.png');
  assert.equal((await adm('/admin/products', bad)).status, 400);
  const over = await adm('/admin/products', fd({ name: 'Typed name', price: 10, mrp: 5 }));
  assert.equal(over.status, 400); assert.match(over.text, /Typed name/);
  await adm('/admin/products/bulk', { ids: 1, price_1: 45, mrp_1: 50, stock_1: 10, was_1: '' });
  assert.deepEqual(Object.values(await get('SELECT price, mrp, stock FROM products WHERE id = 1')), [4500, 5000, 10]);
});
let order;
test('checkout: server prices, minimums and stock', async () => {
  await run('UPDATE products SET price = NULL, mrp = NULL WHERE id = 2'); // a product with its price on request
  await adm('/admin/settings/selling', fd({ accept_orders: 1, show_prices: 1, delivery_charge: 50, free_above: 1000, payments: 'Cash on delivery', low_stock: 10 }));
  await web('/cart/add', { id: 1, qty: 4, price: 1 });
  await web('/cart/add', { id: 2, qty: 3 });
  assert.equal((await web('/checkout', { ...buyer, phone: '123' })).status, 400);
  assert.equal((await web('/cart/add', { id: 1, qty: -4 })).status, 400);
  const r = await web('/checkout', buyer);
  assert.match(r.to, /^\/order\//);
  order = await get('SELECT * FROM orders ORDER BY id DESC');
  assert.deepEqual([order.phone, order.delivery, await stock(1), await stock(2)], ['9876543210', 5000, 6, null]);
  const page = (await web(r.to)).text;
  assert.match(page, /₹230/); assert.match(page, /wa\.me\/919898143281\?text=/);
  assert.match((await web('/cart')).text, /cart is empty/);
  const big = client();
  await big('/cart/add', { id: 1, qty: 6 });
  await adm('/admin/products/bulk', { ids: 1, price_1: 45, mrp_1: 50, stock_1: 5, was_1: 6 });
  assert.equal((await big('/checkout', buyer)).to, '/cart', 'cannot oversell');
  await adm('/admin/products/bulk', { ids: 1, price_1: 45, mrp_1: 50, stock_1: 6, was_1: 5 });
});
test('order admin: edit, cancel, reopen, delete keep stock right', async () => {
  const u = `/admin/orders/${order.id}`;
  assert.equal((await adm(u)).status, 200);
  const [a, b] = await all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', order.id);
  await adm(`${u}/items`, { [`qty_${a.id}`]: 7, [`price_${a.id}`]: 45, [`qty_${b.id}`]: 3, [`price_${b.id}`]: 20, delivery: 0 });
  assert.equal(await stock(1), 3);
  assert.equal((await adm(`${u}/items`, { [`qty_${a.id}`]: 11, [`qty_${b.id}`]: 0 })).status, 400);
  assert.equal(await stock(1), 3); assert.equal((await get('SELECT count(*) n FROM order_items WHERE order_id = ?', order.id)).n, 2, 'failed edit rolls back');
  await adm(`${u}/status`, { status: 'cancelled' }); assert.equal(await stock(1), 10);
  await adm(`${u}/status`, { status: 'confirmed' }); assert.equal(await stock(1), 3);
  assert.match((await adm(`${u}/details`, { ...buyer, name: 'New Name', phone: '9876543210' })).to, /saved/);
  await adm(`${u}/delete`, { x: 1 }); assert.equal(await stock(1), 10);
});
test('settings change the website', async () => {
  await adm('/admin/settings/texts', fd({ announcement: 'Closed Sunday', meta_title: 'T', meta_description: 'D', footer_text: 'F' }));
  assert.match((await web('/')).text, /Closed Sunday/);
  const look = { color_accent: '#112233', color_button: '#223344', color_bg: '#ffffff', color_soft: '#eeeeee', color_text: '#111111', custom_css: '' };
  await adm('/admin/settings/look', fd(look));
  assert.match((await web('/theme.css')).text, /#112233/);
  assert.equal((await adm('/admin/settings/look', fd({ ...look, color_accent: 'red;}' }))).status, 400);
  await saveSettings({ show_prices: '' });
  assert.doesNotMatch((await web('/product/colgate-toothpaste')).text, /₹45/);
  await saveSettings({ show_prices: '1', accept_orders: '' });
  await web('/cart/add', { id: 1, qty: 1 });
  assert.equal((await web('/checkout', buyer)).to, '/cart');
});
test('backup and password change', async () => {
  const b = await adm('/admin/backup');
  const copy = new DatabaseSync(':memory:');
  copy.exec(gunzipSync(b.buf).toString());
  for (const t of ['products', 'orders', 'order_items', 'settings', 'photos'])
    assert.equal(copy.prepare(`SELECT count(*) n FROM ${t}`).get().n, (await get(`SELECT count(*) n FROM ${t}`)).n, t);
  assert.equal((await adm('/admin/account', { username: 'owner', current: 'test-password-1', password: 'short' })).status, 400);
  assert.match((await adm('/admin/account', { username: 'owner', current: 'test-password-1', password: 'a-longer-password' })).to, /done=password/);
  assert.equal((await client()('/admin/login', { username: 'owner', password: 'a-longer-password' })).to, '/admin');
});
test('formatted text cannot inject HTML', () => {
  assert.doesNotMatch(rich('<script>x</script> [a](javascript:x) [b](/a"onx=1)'), /<script|href="javascript|"onx/);
  assert.equal(safeUrl('//evil.example'), '');
});
