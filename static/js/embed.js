// Station and route pages: a map of the trains that serve the page, loaded when scrolled near.
import { fetchJSON, geoOf, loadNetwork, stationLngLat, stationName } from './core.js';
import { LiveMap } from './live.js';

const mapEl = document.getElementById('map');
const mode = mapEl.dataset.mode;
let net, live;

// The train's way along the real rail, optionally only between two of its stops (stop indexes).
function trainLine(id, from = 0, to = Infinity) {
  return geoOf(net, net.trains[id]).pts.filter((p) => p.pos >= from - 1e-6 && p.pos <= to + 1e-6).map((p) => [p.lng, p.lat]);
}

function setup() {
  if (mode === 'station') {
    const idx = net.stationBySlug[mapEl.dataset.station];
    const ids = Object.keys(net.trains).filter((id) => net.trains[id].r.some((s) => s[0] === idx));
    const lines = ids.map((id) => trainLine(id));
    return { ids, lines, stations: [{ name: stationName(net, idx).replace(/ \(.*/, ''), lngLat: stationLngLat(net, idx), strong: true }],
      focus: stationLngLat(net, idx) };
  }
  const a = net.stationBySlug[mapEl.dataset.from];
  const b = net.stationBySlug[mapEl.dataset.to];
  const ids = mapEl.dataset.trains.split(',');
  const lines = ids.map((id) => {
    const r = net.trains[id].r;
    const i = r.findIndex((s) => s[0] === a), j = r.findIndex((s, k) => k > i && s[0] === b);
    return trainLine(id, i, j);
  });
  const stations = [a, b].map((idx) => ({ name: stationName(net, idx).replace(/ \(.*/, ''), lngLat: stationLngLat(net, idx), strong: true }));
  return { ids, lines, stations, bounds: lines.flat() };
}

async function start() {
  net = await loadNetwork(mapEl.dataset.network);
  const cfg = setup();
  live = new LiveMap({
    el: mapEl, net, mode, ids: cfg.ids, padding: () => 50,
    onSelect: (tid) => { location.href = `/train/${net.trains[tid].s}`; },
  });
  await live.init();
  live.setArea({ lines: cfg.lines, stations: cfg.stations });
  if (cfg.focus) live.map.jumpTo({ center: cfg.focus, zoom: 10.5, pitch: 35 });
  else live.fit(cfg.bounds, { duration: 0 });
  const poll = async () => {
    if (document.hidden) return;
    try { const data = await fetchJSON('/api/activetrains'); if (!data.error) live.setActive(data); } catch { /* retry next tick */ }
  };
  poll();
  setInterval(poll, 10000);
}

function boot() {
  start().catch((err) => {
    mapEl.querySelector('.map-poster p').textContent = 'The map could not load. The timetable on this page still works.';
    console.error(err);
  });
}

if ('IntersectionObserver' in window) {
  const io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) { io.disconnect(); boot(); }
  }, { rootMargin: '300px' });
  io.observe(mapEl);
} else {
  boot();
}
