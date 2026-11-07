// Shared helpers: network data, schedule maths, formatting, geometry.

export const DHAKA_OFFSET_MIN = 360; // UTC+6, no DST
export const LIVE_MAX_AGE_MIN = 12;   // newer than this counts as a live position
export const SHOW_MAX_AGE_MIN = 180;  // older positions are not drawn on the overview map
export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

let networkPromise = null;
export function loadNetwork(url) {
  networkPromise ??= fetch(url).then((r) => {
    if (!r.ok) throw new Error('Could not load the train network');
    return r.json();
  }).then((net) => {
    net.bySlug = {};
    for (const [id, t] of Object.entries(net.trains)) { t.id = id; net.bySlug[t.s] = t; }
    net.stationBySlug = {};
    net.stations.forEach((s, i) => { net.stationBySlug[s[3]] = i; });
    return net;
  });
  return networkPromise;
}

export const stationName = (net, idx) => net.stations[idx][2];
export const stationLngLat = (net, idx) => [net.stations[idx][1], net.stations[idx][0]];

export function fmt12(minOfDay) {
  const m = ((Math.round(minOfDay) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const suffix = h < 12 ? 'AM' : 'PM';
  return `${h % 12 || 12}:${String(m % 60).padStart(2, '0')} ${suffix}`;
}

export function dhakaNow(tsSec = Date.now() / 1000) {
  const d = new Date((tsSec + DHAKA_OFFSET_MIN * 60) * 1000);
  return { day: DAY_NAMES[d.getUTCDay()], minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export function ageMinutes(ts) {
  return Math.max(0, Math.floor((Date.now() / 1000 - ts) / 60));
}

export function agoText(mins) {
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h} hr${h > 1 ? 's' : ''} ago`;
  return 'over a day ago';
}

/** 'live' | 'stale' | 'none' from a status object {position, timestamp}. */
export function classify(status) {
  if (!status || !status.timestamp || status.position === undefined) return { state: 'none', age: Infinity };
  const age = ageMinutes(status.timestamp);
  return { state: age <= LIVE_MAX_AGE_MIN ? 'live' : 'stale', age };
}

/** Minutes late (+) or early (-) at the moment of the last position, or null. */
export function computeDelay(train, pos, ts) {
  const r = train.r;
  const i = Math.max(0, Math.min(Math.floor(pos), r.length - 1));
  const j = Math.min(i + 1, r.length - 1);
  const frac = pos - i;
  let expected = r[i][1];
  if (j !== i) {
    let next = r[j][1];
    if (next < expected) next += 1440;
    expected += frac * (next - expected);
  }
  let diff = dhakaNow(ts).minutes - expected;
  while (diff < -720) diff += 1440;
  while (diff > 720) diff -= 1440;
  return Math.round(diff);
}

/** {kind, label} where kind is ontime | late | early. */
export function delayInfo(diff) {
  if (diff === null || diff === undefined) return { kind: 'none', label: 'Unknown' };
  if (Math.abs(diff) < 5) return { kind: 'ontime', label: 'On time' };
  return diff > 0
    ? { kind: 'late', label: `${diff} min late` }
    : { kind: 'early', label: `${-diff} min early` };
}

// ---- geometry -------------------------------------------------------------
const RAD = Math.PI / 180;
export function bearingBetween(a, b) {
  const [lng1, lat1] = [a[0] * RAD, a[1] * RAD];
  const [lng2, lat2] = [b[0] * RAD, b[1] * RAD];
  const y = Math.sin(lng2 - lng1) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(lng2 - lng1);
  return ((Math.atan2(y, x) / RAD) + 360) % 360;
}

export function angleDelta(from, to) {
  return ((to - from + 540) % 360) - 180;
}

export function lerpAngle(from, to, t) {
  return (from + angleDelta(from, to) * t + 360) % 360;
}

/** Position on the station-to-station polyline for a fractional route index. */
export function locate(net, train, pos) {
  const r = train.r;
  const last = r.length - 1;
  const p = Math.max(0, Math.min(pos, last));
  const i = Math.min(Math.floor(p), last);
  const j = Math.min(i + 1, last);
  const a = stationLngLat(net, r[i][0]);
  const b = stationLngLat(net, r[j][0]);
  const f = p - i;
  let bearing;
  if (j !== i) bearing = bearingBetween(a, b);
  else if (i > 0) bearing = bearingBetween(stationLngLat(net, r[i - 1][0]), a);
  else bearing = 0;
  return { lng: a[0] + (b[0] - a[0]) * f, lat: a[1] + (b[1] - a[1]) * f, bearing };
}

/** Expected clock time at each stop given the current delay (never earlier than scheduled). */
export function expectedTimes(train, pos, delay) {
  const lag = Math.max(0, delay || 0);
  return train.r.map((s, idx) => (idx > pos ? { sched: s[1], expected: s[1] + lag } : null));
}

export function routeLine(net, train) {
  return train.r.map((s) => stationLngLat(net, s[0]));
}

export function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const kid of kids) if (kid != null) node.append(kid);
  return node;
}

export async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json();
}

// Shared fill-in for the status block and timetable (train page + dock detail).
export function describeStatus(net, train, status) {
  const { state, age } = classify(status);
  const out = { state, age, delay: null, delayInfo: delayInfo(null), next: null, pos: null };
  if (state === 'none') return out;
  out.pos = Math.max(0, Math.min(status.position, train.r.length - 1));
  out.delay = computeDelay(train, status.position, status.timestamp);
  out.delayInfo = delayInfo(out.delay);
  const nextIdx = Math.floor(out.pos) + 1;
  if (nextIdx < train.r.length) {
    out.next = {
      idx: nextIdx,
      name: stationName(net, train.r[nextIdx][0]),
      expected: train.r[nextIdx][1] + Math.max(0, out.delay),
    };
  }
  return out;
}

export function paintTimetable(table, train, info) {
  const rows = [...table.querySelectorAll('tbody tr')];
  table.classList.toggle('has-live', info.state !== 'none');
  rows.forEach((row) => {
    row.classList.remove('passed', 'next');
    const th = row.querySelector('th');
    th.style.setProperty('--fill', '0%');
    th.querySelector('.pip')?.remove();
    row.querySelector('.eta').textContent = '';
    row.querySelector('.eta').className = 'eta';
  });
  if (info.state === 'none') return;

  const i = Math.floor(info.pos);
  const f = info.pos - i;
  rows.forEach((row, idx) => {
    const th = row.querySelector('th');
    if (idx < i) { row.classList.add('passed'); th.style.setProperty('--fill', '100%'); }
    else if (idx === i) {
      row.classList.add('passed');
      const a = Math.min(1, 2 * f);
      th.style.setProperty('--fill', `${idx === 0 && f === 0 ? 50 : 50 + a * 50}%`);
      if (f < 0.5) th.append(el('i', { class: 'pip', 'aria-hidden': 'true' }));
    } else if (idx === i + 1 && f > 0.5) {
      th.style.setProperty('--fill', `${(2 * f - 1) * 50}%`);
      th.append(el('i', { class: 'pip', 'aria-hidden': 'true' }));
    }
    if (idx === i + 1) row.classList.add('next');
    if (idx > i) {
      const cell = row.querySelector('.eta');
      cell.textContent = fmt12(train.r[idx][1] + Math.max(0, info.delay));
      if (info.delay >= 5) cell.classList.add('late');
    }
  });
}

/** Fill a status block marked with data-role pill|delay|next|seen from describeStatus() output. */
export function paintStatus(root, info) {
  const q = (role) => root.querySelector(`[data-role="${role}"]`);
  const pill = q('pill'), delay = q('delay'), next = q('next'), seen = q('seen');
  pill.dataset.state = info.state;
  pill.querySelector('span').textContent = info.state === 'live' ? 'Live now'
    : info.state === 'stale' ? `Last seen ${agoText(info.age)}` : 'No recent position';
  delay.className = info.state === 'none' ? '' : info.delayInfo.kind;
  delay.textContent = info.state === 'none' ? '–' : info.delayInfo.label;
  next.textContent = info.next ? `${info.next.name.replace(/ \(.*/, '')} ${fmt12(info.next.expected)}` : '–';
  seen.textContent = info.state === 'none' ? 'Not yet' : agoText(info.age);
}

export const shortName = (name) => name.replace(/ \(.*/, '');
