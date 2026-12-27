import express from 'express';
import helmet from 'helmet';
import path from 'node:path';
import { client, get, loadSettings, settings } from './db.js';
import * as lib from './lib.js';
import { shop } from './shop.js';
import { admin } from './admin.js';

export const app = express();
const here = import.meta.dirname;
const prod = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
const proxies = Number(process.env.TRUST_PROXY || (process.env.VERCEL ? 1 : 0));
if (proxies) app.set('trust proxy', proxies);
app.set('view engine', 'ejs');
app.set('views', path.join(here, 'views'));
if (prod) app.enable('view cache');

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"], styleSrc: ["'self'"], scriptSrc: ["'self'"], fontSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'blob:'], formAction: ["'self'"], frameAncestors: ["'none'"],
      upgradeInsecureRequests: null,
    },
  },
  // Browsers send "Origin: null" on form posts under no-referrer, which would break the origin check below.
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  strictTransportSecurity: prod,
}));

app.use(express.static(path.join(here, 'public'), { maxAge: prod ? '1h' : 0 }));

// Photo names are random and never reused, so browsers and the CDN may keep them.
app.get('/uploads/:file', async (req, res, next) => {
  const p = await get('SELECT data FROM photos WHERE file = ?', req.params.file);
  if (!p) return next();
  res.type('webp').set('Cache-Control', 'public, max-age=2592000, s-maxage=2592000').send(Buffer.from(p.data));
});

// CSRF: every state-changing request must come from a page on this same site.
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  let host;
  try { host = new URL(req.get('origin') || req.get('referer')).host; } catch { /* missing or "null" */ }
  if (host && host === req.host) return next();
  res.status(403).send('Request blocked: it did not come from this website.');
});

app.use(express.urlencoded({ extended: false, limit: '1mb', parameterLimit: 5000 }));

app.use(async (req, res, next) => {
  await loadSettings();
  req.cookies = Object.fromEntries((req.get('cookie') || '').split(';').map(c => {
    const i = c.indexOf('=');
    return [c.slice(0, i).trim(), c.slice(i + 1).trim()];
  }));
  Object.assign(res.locals, {
    ...lib, s: settings(), path: req.path, title: '', description: '',
  });
  next();
});

app.get('/theme.css', (req, res) => {
  const s = settings();
  res.type('css').set('Cache-Control', 'no-cache').send(
    `:root{--accent:${s.color_accent};--button:${s.color_button};--bg:${s.color_bg};--soft:${s.color_soft};--text:${s.color_text}}\n${req.query.admin ? '' : s.custom_css}`);
});

app.use('/admin', admin);
app.use(shop);

app.use((req, res) => res.status(404).render('message', {
  title: 'Page not found', text: 'This page may have been moved or removed.', link: '/shop', label: 'See all products',
}));
app.use((err, req, res, next) => {
  const known = err instanceof lib.Invalid || err.name === 'MulterError' || err.status === 413;
  if (!known) console.error(err);
  if (res.headersSent) return next(err);
  const text = err.code === 'LIMIT_FILE_SIZE' ? 'That photo is over 10 MB. Please use a smaller one.'
    : err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Please add up to 8 photos at a time.'
    : known ? err.message : 'The website hit a problem. Please go back and try again.';
  res.status(known ? 400 : 500).render('message', { title: known ? 'Please check this' : 'Something went wrong', text, link: 'back', label: 'Go back' });
});

export default app; // Vercel runs this

if (process.argv[1] === import.meta.filename) {
  const port = process.env.PORT || 3000;
  const server = app.listen(port, err => {
    if (err) throw err;
    console.log(`Store:  http://localhost:${port}\nAdmin:  http://localhost:${port}/admin`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => { client.close(); process.exit(0); }));
}
