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
for (const i of $$('[data-preview]')) i.addEventListener('change', () => {
  i.parentElement.querySelector('.previews')?.remove();
  const box = document.createElement('div');
  box.className = 'previews';
  for (const file of i.files) { const m = new Image(); m.src = URL.createObjectURL(file); m.alt = file.name; box.append(m); }
  i.after(box);
});
