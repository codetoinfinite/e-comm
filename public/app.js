document.documentElement.classList.add('js');
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

let timer;
function toast(text, link) {
  const t = document.querySelector('.toast');
  t.textContent = text;
  if (link) { const a = document.createElement('a'); a.href = '/cart'; a.textContent = 'View cart'; t.append(a); }
  t.classList.add('on');
  clearTimeout(timer);
  timer = setTimeout(() => t.classList.remove('on'), 5000);
}
for (const f of $$('[data-add]')) f.addEventListener('submit', async e => {
  e.preventDefault();
  const b = f.querySelector('button');
  b.disabled = true;
  try {
    const r = await fetch(f.action, { method: 'POST', body: new URLSearchParams(new FormData(f)), headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error();
    const { count, message } = await r.json();
    const c = document.querySelector('[data-cart-count]');
    c.textContent = count; c.hidden = false;
    toast(message, true);
  } catch { toast('Could not add this to your cart. Please reload the page and try again.'); }
  b.disabled = false;
});
for (const f of $$('[data-cart]')) f.addEventListener('change', () => f.reportValidity() && f.submit());
for (const s of $$('[data-submit]')) s.addEventListener('change', () => s.form.submit());
for (const f of $$('[data-once]')) f.addEventListener('submit', () => { for (const b of $$('button', f)) b.disabled = true; });
addEventListener('pageshow', e => { if (e.persisted) for (const b of $$('[data-once] button')) b.disabled = false; });
for (const a of $$('[data-thumb]')) a.addEventListener('click', e => { e.preventDefault(); document.querySelector('.gallery-main').src = a.href; });
/* Product page: a mouse over the photo shows that part enlarged beside it. Touch screens keep pinch zoom. */
for (const box of $$('.zoom')) {
  const K = 2.5, main = box.querySelector('.gallery-main'), product = box.closest('.product');
  const usable = matchMedia('(hover: hover) and (pointer: fine) and (min-width: 761px)');
  const lens = document.createElement('div'), pane = document.createElement('div'), big = new Image();
  lens.className = 'zoom-lens'; pane.className = 'zoom-pane'; pane.setAttribute('aria-hidden', 'true'); big.alt = '';
  lens.style.width = lens.style.height = `${100 / K}%`;
  big.style.width = big.style.height = `${K * 100}%`;
  pane.append(big); box.append(lens); product.append(pane);
  box.addEventListener('mousemove', e => {
    if (!usable.matches || main.src.endsWith('.svg')) return;
    if (big.src !== main.src) big.src = main.src;
    const r = main.getBoundingClientRect(), at = (p, size) => Math.min(K - 1, Math.max(0, p / size * K - .5));
    const x = at(e.clientX - r.left, r.width), y = at(e.clientY - r.top, r.height);
    lens.style.transform = `translate(${x * 100}%, ${y * 100}%)`;
    big.style.transform = `translate(${-x / K * 100}%, ${-y / K * 100}%)`;
    product.classList.add('zoom-on');
  });
  box.addEventListener('mouseleave', () => product.classList.remove('zoom-on'));
}
for (const b of $$('[data-print]')) b.addEventListener('click', () => print());
for (const a of $$('[data-back]')) a.addEventListener('click', e => { e.preventDefault(); history.back(); });
for (const [s, w] of [['.filters', 760], ['.side-menu', 860]]) for (const d of $$(s)) {
  const m = matchMedia(`(max-width: ${w}px)`);
  const set = () => { d.open = !m.matches; };
  set(); m.addEventListener('change', set);
}

for (const f of $$('[data-confirm]')) f.addEventListener('submit', e => {
  e.preventDefault();
  const d = document.getElementById('confirm');
  d.querySelector('p').textContent = f.dataset.confirm;
  d.returnValue = '';
  d.onclose = () => { if (d.returnValue === 'yes') f.submit(); };
  d.showModal();
});
/* Hosts such as Vercel refuse uploads over 4.5 MB, so big photos are made smaller here before they are sent. */
const MAX_UPLOAD = 4.2e6;
async function shrink(file) {
  if (file.size < 400e3) return file;
  try {
    const img = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = Object.assign(document.createElement('canvas'), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
    const g = c.getContext('2d'), blob = type => new Promise(r => c.toBlob(r, type, .85));
    g.drawImage(img, 0, 0, c.width, c.height);
    let b = await blob('image/webp');
    if (b?.type !== 'image/webp') { // Safari cannot make WebP; JPEG needs a solid background
      g.globalCompositeOperation = 'destination-over'; g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      b = await blob('image/jpeg');
    }
    return b && b.size < file.size ? new File([b], file.name, { type: b.type }) : file;
  } catch { return file; }
}
for (const i of $$('[data-preview]')) i.addEventListener('change', async () => {
  const buttons = $$('button', i.form), dt = new DataTransfer();
  for (const b of buttons) b.disabled = true;
  for (const file of [...i.files]) dt.items.add(await shrink(file));
  i.files = dt.files;
  for (const b of buttons) b.disabled = false;
  i.setCustomValidity([...i.files].reduce((n, f) => n + f.size, 0) > MAX_UPLOAD ? 'These photos are too large to send together. Please choose fewer or smaller ones.' : '');
  i.reportValidity();
  i.parentElement.querySelector('.previews')?.remove();
  const box = document.createElement('div');
  box.className = 'previews';
  for (const file of i.files) { const m = new Image(); m.src = URL.createObjectURL(file); m.alt = file.name; box.append(m); }
  i.after(box);
});
