// Train page: live status, today's running day, and a lazily loaded 3D map.
import {
  classify, describeStatus, dhakaNow, el, fetchJSON, loadNetwork, paintSpeed, paintStatus, paintTimetable,
} from './core.js';
import { LiveMap } from './live.js';
import { Motion } from './motion.js';

const $ = (s, r = document) => r.querySelector(s);
const mapEl = $('#map');
const tid = mapEl.dataset.train;
let net, train, status = null, live = null, mapStarted = false, flew = false, livePos = null;
// The card has its own motion, so speed and position keep moving even before the map has loaded.
let motion = null;

// Which weekday is it in Dhaka, and does this train run?
(function today() {
  const { day } = dhakaNow();
  const chips = $('.days');
  const off = (chips.dataset.off || '').split(',').filter(Boolean);
  chips.querySelector(`[data-day="${day}"]`)?.classList.add('today');
  const note = $('#runsToday');
  note.hidden = false;
  note.classList.toggle('no', off.includes(day));
  note.textContent = off.includes(day) ? 'Off day today, not running' : 'Scheduled to run today';
})();

function paint() {
  livePos = motion?.ready ? motion.at(Date.now() / 1000, true).pos : null;
  const info = describeStatus(net, train, status, livePos, motion);
  paintStatus($('#status'), info);
  paintSpeed($('#hudSpeed'), info.live);
  paintTimetable($('#timetable'), train, info);
  return info;
}

async function pollStatus() {
  if (document.hidden) return;
  try {
    const res = await fetchJSON(`/api/train/${tid}`);
    status = res.status && res.status.timestamp ? res.status : null;
  } catch { /* keep the previous status */ }
  if (status) motion.push(status);
  const info = paint();
  if (live) {
    if (status) { if (live.selected === tid) live.feed(tid, status); else live.setActive({ [tid]: status }); }
    maybeFly(info);
  }
}

function maybeFly(info) {
  if (flew || !live) return;
  if (info.state === 'none') {
    if (!$('.map-note')) mapEl.append(el('p', { class: 'map-note', text: 'No recent position for this train. The map shows its route and stops.' }));
    return;
  }
  flew = true;
  $('.map-note')?.remove();
  $('#hud').hidden = false;
  live.select(tid, status);
}

async function startMap() {
  if (mapStarted) return;
  mapStarted = true;
  const map = new LiveMap({
    el: mapEl, net, mode: 'train', ids: [tid], padding: () => 50,
    onFollow: (on) => $('#hudFollow').setAttribute('aria-pressed', String(on)),
    onCamera: (name) => $('#hud').querySelectorAll('[data-cam]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.cam === name))),
  });
  try {
    await map.init();
  } catch (err) {
    mapEl.querySelector('.map-poster p').textContent = 'The map could not load. The timetable still works.';
    return;
  }
  live = map;   // published only now: the status poll must not select a train before the map has its layers
  live.setStations('sel-stations', train, -1);
  live.refreshSelectionLines();
  live.fit(train.r.map((s) => [net.stations[s[0]][1], net.stations[s[0]][0]]), { duration: 0 });
  if (status) live.setActive({ [tid]: status });
  maybeFly(describeStatus(net, train, status));
}

$('#hud').querySelectorAll('[data-cam]').forEach((b) => b.addEventListener('click', () => live?.setCamera(b.dataset.cam)));
$('#hudFollow').addEventListener('click', () => {
  if (!live) return;
  if (live.following) live.setFollowing(false); else live.setCamera(live.camName);
});

(async function boot() {
  net = await loadNetwork(mapEl.dataset.network);
  train = net.trains[tid];
  motion = new Motion(net, train);
  await pollStatus();
  setInterval(pollStatus, 10000);
  setInterval(() => { if (status && !document.hidden) paint(); }, 1000);   // speed, position and "last seen" keep moving
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollStatus(); });
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { io.disconnect(); startMap(); }
    }, { rootMargin: '300px' });
    io.observe(mapEl);
  } else {
    startMap();
  }
})();
