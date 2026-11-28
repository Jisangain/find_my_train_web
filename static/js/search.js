// Type-ahead for every search form marked data-suggest. Works as a plain GET form without JS.
let indexPromise = null;
const loadIndex = () => (indexPromise ??= fetch('/api/search-index.json').then((r) => r.json()));

function score(text, q) {
  const t = text.toLowerCase();
  if (t === q) return 0;
  if (t.startsWith(q)) return 1;
  if (t.split(/\s+/).some((w) => w.startsWith(q))) return 2;
  if (t.includes(q)) return 3;
  return 9;
}

function search(index, raw) {
  const q = raw.trim().toLowerCase();
  if (!q) return [];
  const trains = index.trains.map(([label, slug, route, number, bn]) => {
    const s = Math.min(
      /^\d+$/.test(q) ? (number === q ? 0 : number.startsWith(q) ? 1 : 9) : 9,
      score(label, q), score(route, q) + 2, bn ? score(bn, q) : 9);
    return { type: 'train', s, label, slug, sub: route, key: number };
  });
  const stations = index.stations.map(([name, slug, aka, count, bn]) => ({
    type: 'station', s: Math.min(score(name, q), aka ? score(aka, q) : 9, bn ? score(bn, q) : 9), label: name, slug,
    sub: `${count} train${count === 1 ? '' : 's'}`, key: 'Stn',
  }));
  return [...trains, ...stations].filter((r) => r.s < 9)
    .sort((a, b) => a.s - b.s || (a.type === b.type ? a.label.localeCompare(b.label) : a.type === 'train' ? -1 : 1))
    .slice(0, 8);
}

function mount(form) {
  const input = form.querySelector('input[type="search"]');
  const list = form.querySelector('.suggest');
  let results = [];
  let active = -1;

  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; };
  const highlight = (i) => {
    active = i;
    [...list.children].forEach((li, n) => li.setAttribute('aria-selected', String(n === i)));
    if (i >= 0) input.setAttribute('aria-activedescendant', list.children[i].id);
  };

  function pick(r) {
    close();
    if (form.dataset.pick === 'select' && r.type === 'train') {
      input.value = '';
      window.dispatchEvent(new CustomEvent('train-pick', { detail: { slug: r.slug } }));
      return;
    }
    location.href = `/${r.type}/${r.slug}`;
  }

  function render() {
    list.replaceChildren();
    if (!input.value.trim()) return close();
    if (!results.length) {
      const li = document.createElement('li');
      li.className = 'none';
      li.textContent = 'No match. Try a train number or a station name.';
      list.append(li);
    }
    results.forEach((r, n) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.id = `${list.id}-${n}`;
      const k = document.createElement('span');
      k.className = r.type === 'station' ? 'k stn' : 'k';
      k.textContent = r.key;
      const b = document.createElement('b');
      b.textContent = r.label;
      const s = document.createElement('small');
      s.textContent = r.sub;
      li.append(k, b, s);
      li.addEventListener('mousedown', (e) => { e.preventDefault(); pick(r); });
      list.append(li);
    });
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    active = -1;
  }

  input.addEventListener('input', async () => {
    const index = await loadIndex();
    results = search(index, input.value);
    render();
  });
  input.addEventListener('focus', () => { loadIndex(); if (input.value.trim()) input.dispatchEvent(new Event('input')); });
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (e) => {
    if (list.hidden || !results.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); highlight((active + 1) % results.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); highlight((active - 1 + results.length) % results.length); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(results[active]); }
    else if (e.key === 'Escape') close();
  });
  form.addEventListener('submit', (e) => {
    // A single clear match goes straight to its page.
    const exact = results.length && results[0].s === 0 ? results[0] : null;
    if (exact) { e.preventDefault(); pick(exact); }
  });
}

document.querySelectorAll('form[data-suggest]').forEach(mount);
