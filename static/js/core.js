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
    net.stations.forEach((s, i) => { if (s[3]) net.stationBySlug[s[3]] = i; });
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

const MOVING_KMH = 3;          // the app calls a train moving from this speed
const STALE_AFTER = 300;       // s a report is trusted when it came with no movement plan
const ESTIMATED_AFTER = 180;   // s after which a position driven by the plan is called an estimate

/**
 * What to say about a train right now, with the Android app's rules (LiveTrainSnapshot.compute):
 *   stale      the report is older than the movement predicted from it: the plan's 10 minutes, else 5
 *   estimated  still moving on the plan, but the report is more than 3 minutes old
 *   moving     at least 3 km/h (or no speed at all and the tracker says it is moving)
 *   stopped    anything else
 * kmh is the speed the train is shown at, null when there is none. With a Motion it follows the predicted
 * motion, so it agrees with the map; without one it is the reported speed.
 */
export function liveStatus(status, motion = null, nowSec = Date.now() / 1000) {
  if (!status || !status.timestamp || status.position === undefined) return { state: 'none', kmh: null };
  const age = nowSec - status.timestamp;
  const plan = Array.isArray(status.plan) && status.plan.length > 1 ? Number(status.plan[status.plan.length - 1][1]) : null;
  const planEnd = motion?.plan ? motion.horizon : plan;
  if (age > (planEnd ?? STALE_AFTER)) return { state: 'stale', kmh: null };
  const reported = Number.isFinite(status.speed_kmh) ? Math.max(0, status.speed_kmh) : null;
  const kmh = motion?.ready ? motion.displayKmh(nowSec) : reported;
  if (planEnd !== null && age > ESTIMATED_AFTER) return { state: 'estimated', kmh };
  const moving = (kmh ?? 0) >= MOVING_KMH || (kmh === null && status.moving === true);
  return { state: moving ? 'moving' : 'stopped', kmh };
}

/** '62 km/h' (with a ~ for an estimate), or '' when there is no speed worth showing. */
export function speedText({ state, kmh }) {
  if (kmh === null || kmh === undefined || (state !== 'moving' && state !== 'estimated')) return '';
  return `${state === 'estimated' ? '~' : ''}${Math.round(kmh)} km/h`;
}

const setText = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };

/** The speed readout on the map: shown while the train is live, hidden otherwise. */
export function paintSpeed(node, live) {
  if (!node) return;
  const show = live.state === 'moving' || live.state === 'stopped' || live.state === 'estimated';
  node.hidden = !show;
  if (!show) return;
  node.dataset.state = live.state;
  node.title = live.state === 'estimated' ? 'Estimated from the last report' : '';
  setText(node.querySelector('b'), speedText(live) || (live.state === 'stopped' ? 'Stopped' : 'Moving'));
}

/** Minutes of the day in Dhaka for a unix timestamp, with seconds as a fraction. */
function dhakaMinuteOfDay(tsSec) {
  return ((((tsSec + DHAKA_OFFSET_MIN * 60) % 86400) + 86400) % 86400) / 60;
}

const mod1440 = (x) => ((x % 1440) + 1440) % 1440;

/**
 * Minutes late (+) or early (-) at the moment of the last position.
 * Same method as the Android app: the timetable is shifted so the first departure is minute 0 (so a
 * night run that crosses midnight stays increasing), the scheduled time at the position is found by
 * interpolating between stops, and the difference to the clock time is wrapped to +-12 hours.
 */
export function computeDelay(train, pos, ts) {
  const r = train.r;
  if (r.length < 2) return 0;
  const first = r[0][1];
  const shifted = [];
  let prev = null;
  for (const [, m] of r) {
    let v = mod1440(m - first);
    if (prev !== null && v < prev) v += 1440;
    shifted.push(v);
    prev = v;
  }
  const p = Math.max(0, Math.min(pos, r.length - 1));
  const i = Math.min(Math.floor(p), r.length - 2);
  const expected = shifted[i] + (p - i) * (shifted[i + 1] - shifted[i]);
  let diff = mod1440(mod1440(dhakaMinuteOfDay(ts) - first) - expected);
  if (diff > 720) diff -= 1440;
  return Math.sign(diff) * Math.round(Math.abs(diff));
}

function hm(minutes) {
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return h && m ? `${h}h${m}m` : h ? `${h}h` : `${m}m`;
}

/** {kind, label}: kind is ontime | late | early (within 2 minutes still reads as on time on the map). */
export function delayInfo(diff) {
  if (diff === null || diff === undefined) return { kind: 'none', label: 'Unknown' };
  if (diff === 0) return { kind: 'ontime', label: 'On time' };
  const label = `${hm(Math.abs(diff))} ${diff > 0 ? 'late' : 'early'}`;
  if (Math.abs(diff) <= 2) return { kind: 'ontime', label };
  return { kind: diff > 0 ? 'late' : 'early', label };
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

/** Decodes a Google encoded polyline (precision 1e5) into [{lat, lng}]. */
function decodePolyline(encoded) {
  const out = [];
  let i = 0, lat = 0, lng = 0;
  while (i < encoded.length) {
    for (let axis = 0; axis < 2; axis++) {
      let shift = 0, result = 0, b;
      do {
        b = encoded.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20 && i < encoded.length);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += delta; else lng += delta;
    }
    out.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return out;
}

/** The mapped rail between two nodes as points running a to b, or null where the map data has none. */
function railBetween(net, a, b) {
  const track = net.track;
  if (!track || a === b) return null;
  const cache = (track.cache ??= new Map());
  const key = `${a},${b}`;
  if (cache.has(key)) return cache.get(key);
  let pts = null;
  if (track.s[key] !== undefined) pts = decodePolyline(track.s[key]);
  else if (track.s[`${b},${a}`] !== undefined) pts = decodePolyline(track.s[`${b},${a}`]).reverse();
  if (pts && pts.length < 2) pts = null;
  cache.set(key, pts);
  return pts;
}

/** Where a node sits on the route: its place snapped onto the rails if known, else its own coordinates. */
function onRoute(net, node) {
  const snapped = net.track?.p[node];
  return snapped ? { lat: snapped[0], lng: snapped[1] } : { lat: net.stations[node][0], lng: net.stations[node][1] };
}

/** The places a train passes, as listed: {node, pos, kind, lng, lat}, with each station's own coordinates. */
export function marksOf(net, train) {
  return (train.marks ??= train.w.map(([node, pos, kind]) => (
    { node, pos, kind, lng: net.stations[node][1], lat: net.stations[node][0] })));
}

/**
 * The hops of a route, one per pair of neighbouring places in the list: the real rail between them where the
 * map has it, else a straight line (rail is null). Bend markers count as places, so the line through one is
 * straight until track.db is rebuilt from the current data.json.
 */
export function hopsOf(net, train) {
  const marks = marksOf(net, train);
  return marks.slice(1).map((to, i) => ({ from: marks[i], to, rail: railBetween(net, marks[i].node, to.node) }));
}

/** A hop as [lng, lat] pairs, for drawing. */
export function hopLine(net, { from, to, rail }) {
  return (rail ?? [onRoute(net, from.node), onRoute(net, to.node)]).map((q) => [q.lng, q.lat]);
}

/**
 * The way a train runs, built the way the Android app does it (RouteGeometry in track_service.dart): the real
 * rail between each pair of neighbouring stations where the map has it, a straight line where it does not.
 *
 *   pts    the route as a polyline; each point has its stop-index position {lng, lat, pos, stop, real}
 *   cum    metres along the route at each point; total is the whole length
 *   marks  the places the train passes (see marksOf)
 *
 * Within each hop the position runs evenly along the way, which is how the app turns where a phone is on the
 * track into the position the tracker reports. Rail pieces do not always meet exactly at a station; the app
 * counts the gap as part of the hop that follows it, and so does this.
 */
export function geoOf(net, train) {
  if (train.geo) return train.geo;
  const marks = marksOf(net, train);
  const pts = [];

  for (const { from, to, rail } of hopsOf(net, train)) {
    const last = pts[pts.length - 1];
    // With no rail the hop is a straight line to the next station, from wherever the previous hop ended.
    const line = rail ?? (last ? [onRoute(net, to.node)] : [onRoute(net, from.node), onRoute(net, to.node)]);
    const gap = last ? metersBetween(last, line[0]) : 0;
    const joined = !last || gap < 0.5;   // the hop starts where the previous one ended
    const along = [joined ? 0 : gap];
    let run = along[0];
    for (let k = 1; k < line.length; k++) along.push((run += metersBetween(line[k - 1], line[k])));
    const span = to.pos - from.pos;
    for (let k = 0; k < line.length; k++) {
      const q = line[k];
      const stop = (k === 0 && !last && from.kind === 1) || (k === line.length - 1 && to.kind === 1);
      if (k === 0 && last && joined) { last.stop ||= stop; continue; }
      pts.push({ lng: q.lng, lat: q.lat, stop, pos: from.pos + (run > 0 ? span * (along[k] / run) : 0), real: !!rail && k > 0 });
    }
  }
  if (!pts.length) pts.push({ ...onRoute(net, marks[0].node), pos: 0, stop: false, real: false });

  train.geo = smoothed(pts);
  return train.geo;
}

const CURVE_R = 200;   // m: radius used to round the corners of straight-line stretches

/**
 * Rounds the corners of the straight-line stretches of a route. Without mapped rail the data only has a
 * point per station or bend, so the line turns sharply at each one; a real train takes a curve. Mapped
 * rail is left alone, since it already follows the curves. Stops stay exactly where they are, and so do
 * reversals (turns of more than about 100 degrees).
 */
function smoothed(pts) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], v = pts[i], b = pts[i + 1];
    if (v.stop || (v.real && b.real)) { out.push(v); continue; }
    const la = metersBetween(a, v), lb = metersBetween(v, b);
    if (la < 1 || lb < 1) { out.push(v); continue; }
    const kx = 111320 * Math.cos(v.lat * RAD), ky = 110574;
    const ux = ((a.lng - v.lng) * kx) / la, uy = ((a.lat - v.lat) * ky) / la;   // unit vector towards the previous point
    const wx = ((b.lng - v.lng) * kx) / lb, wy = ((b.lat - v.lat) * ky) / lb;   // and towards the next
    const turn = Math.PI - Math.acos(Math.max(-1, Math.min(1, ux * wx + uy * wy)));
    if (turn < 0.05 || turn > 1.75) { out.push(v); continue; }
    const t = Math.min(CURVE_R * Math.tan(turn / 2), 0.45 * la, 0.45 * lb);
    const p1 = { lng: v.lng + (ux * t) / kx, lat: v.lat + (uy * t) / ky, pos: v.pos + (a.pos - v.pos) * (t / la) };
    const p2 = { lng: v.lng + (wx * t) / kx, lat: v.lat + (wy * t) / ky, pos: v.pos + (b.pos - v.pos) * (t / lb) };
    const n = Math.max(2, Math.ceil((t * turn) / 12));
    for (let k = 0; k <= n; k++) {
      const s = k / n, q = 1 - s;
      out.push({
        lng: q * q * p1.lng + 2 * q * s * v.lng + s * s * p2.lng,
        lat: q * q * p1.lat + 2 * q * s * v.lat + s * s * p2.lat,
        pos: p1.pos + (p2.pos - p1.pos) * s, stop: false, real: false,
      });
    }
  }
  out.push(pts[pts.length - 1]);
  const cum = [0];
  for (let k = 1; k < out.length; k++) cum.push(cum[k - 1] + metersBetween(out[k - 1], out[k]));
  return { pts: out, cum, total: cum[cum.length - 1] };
}

function metersBetween(a, b) {
  const kx = 111320 * Math.cos(((a.lat + b.lat) / 2) * RAD), ky = 110574;
  const dx = (b.lng - a.lng) * kx, dy = (b.lat - a.lat) * ky;
  return Math.sqrt(dx * dx + dy * dy);
}

/** Index k such that pts[k].pos <= p <= pts[k+1].pos (last segment for p at the very end). */
function segmentAt(pts, p) {
  let lo = 0, hi = pts.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pts[mid].pos <= p) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Metres along the way for a stop-index position. */
export function metersAtPos(net, train, pos) {
  const { pts, cum } = geoOf(net, train);
  const p = Math.max(0, Math.min(pos, train.r.length - 1));
  const k = segmentAt(pts, p);
  const span = pts[k + 1].pos - pts[k].pos;
  const f = span > 0 ? Math.min(1, (p - pts[k].pos) / span) : 0;
  return cum[k] + f * (cum[k + 1] - cum[k]);
}

/** Stop-index position for a distance along the way. */
export function posAtMeters(net, train, m) {
  const { pts, cum, total } = geoOf(net, train);
  const d = Math.max(0, Math.min(m, total));
  let lo = 0, hi = pts.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= d) lo = mid; else hi = mid - 1;
  }
  const len = cum[lo + 1] - cum[lo];
  const f = len > 0 ? (d - cum[lo]) / len : 0;
  return pts[lo].pos + f * (pts[lo + 1].pos - pts[lo].pos);
}

/** Where on the map a stop-index position is, and which way the train faces there. */
export function locate(net, train, pos) {
  const { pts } = geoOf(net, train);
  const p = Math.max(0, Math.min(pos, train.r.length - 1));
  const k = segmentAt(pts, p);
  const a = pts[k], b = pts[k + 1];
  const span = b.pos - a.pos;
  const f = span > 0 ? Math.min(1, (p - a.pos) / span) : 0;
  // Zero-length hops carry no direction; look a little further along the way for one.
  let from = k, to = k + 1;
  while (to < pts.length - 1 && metersBetween(pts[from], pts[to]) < 1) to++;
  while (from > 0 && metersBetween(pts[from], pts[to]) < 1) from--;
  const bearing = bearingBetween([pts[from].lng, pts[from].lat], [pts[to].lng, pts[to].lat]);
  return { lng: a.lng + (b.lng - a.lng) * f, lat: a.lat + (b.lat - a.lat) * f, bearing };
}

/** The route as two lines split at a position: what has been run and what is left. */
export function splitRoute(net, train, pos) {
  const { pts } = geoOf(net, train);
  const here = locate(net, train, pos);
  const point = [here.lng, here.lat];
  const k = segmentAt(pts, Math.max(0, Math.min(pos, train.r.length - 1)));
  const all = pts.map((q) => [q.lng, q.lat]);
  return { done: [...all.slice(0, k + 1), point], todo: [point, ...all.slice(k + 1)] };
}

export function routeLine(net, train) {
  return geoOf(net, train).pts.map((q) => [q.lng, q.lat]);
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
// posOverride lets the page show where the train is estimated to be now instead of where it was last seen.
export function describeStatus(net, train, status, posOverride = null, motion = null) {
  const { state, age } = classify(status);
  const out = { state, age, delay: null, delayInfo: delayInfo(null), next: null, pos: null, live: liveStatus(status, motion) };
  if (state === 'none') return out;
  out.pos = Math.max(0, Math.min(posOverride ?? status.position, train.r.length - 1));
  out.delay = computeDelay(train, status.position, status.timestamp);
  out.delayInfo = delayInfo(out.delay);
  const nextIdx = Math.floor(out.pos) + 1;
  if (nextIdx < train.r.length) {
    out.next = {
      idx: nextIdx,
      name: stationName(net, train.r[nextIdx][0]),
      expected: train.r[nextIdx][1] + out.delay,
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
      cell.textContent = fmt12(train.r[idx][1] + info.delay);
      if (info.delay >= 5) cell.classList.add('late');
      else if (info.delay <= -5) cell.classList.add('early');
    }
  });
}

/** Fill a status block marked with data-role pill|delay|next|seen from describeStatus() output. */
export function paintStatus(root, info) {
  const q = (role) => root.querySelector(`[data-role="${role}"]`);
  const pill = q('pill'), delay = q('delay'), next = q('next'), seen = q('seen');
  const { state } = info.live;
  pill.dataset.state = state;
  setText(pill.querySelector('span'), {
    moving: 'Moving', stopped: 'Stopped', estimated: 'Estimated',
    stale: `Last seen ${agoText(info.age)}`, none: 'No recent position',
  }[state]);
  setText(q('speed'), speedText(info.live));
  delay.className = info.state === 'none' ? '' : info.delayInfo.kind;
  setText(delay, info.state === 'none' ? '–' : info.delayInfo.label);
  setText(next, info.next ? `${info.next.name.replace(/ \(.*/, '')} ${fmt12(info.next.expected)}` : '–');
  setText(seen, info.state === 'none' ? 'Not yet' : agoText(info.age));
}

export const shortName = (name) => name.replace(/ \(.*/, '');
