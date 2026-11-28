// Home page: live map + dock (live list, trip planner, train detail).
import {
  SHOW_MAX_AGE_MIN, classify, delayInfo, computeDelay, describeStatus, dhakaNow, el, fetchJSON, liveStatus,
  loadNetwork, paintSpeed, paintStatus, paintTimetable, shortName, speedText, stationName, fmt12, agoText,
} from './core.js';
import { LiveMap } from './live.js';

const $ = (s, r = document) => r.querySelector(s);
const mapEl = $('#map');
const dock = $('#dock');
const dockDetail = $('#dockDetail');
const hud = $('#hud');
const mobile = () => matchMedia('(max-width: 900px)').matches;

let net, live, active = {}, selected = null, detailRoot = null, livePos = null;
const homeTitle = document.title;

// ---- dock chrome -----------------------------------------------------------
function setSheet(state) {
  dock.dataset.state = state;
  $('.dock-handle').setAttribute('aria-expanded', String(state === 'open'));
}

$('.dock-handle').addEventListener('click', () => setSheet(dock.dataset.state !== 'open' ? 'open' : 'peek'));

// On a phone the panel is a bottom sheet: dragging its top edge up opens it and down tucks it away,
// instead of the touch scrolling the page underneath (which would pull the sections below the map over it).
function dragSheet(node) {
  let startY = null, dragged = false;
  node.addEventListener('pointerdown', (e) => { if (mobile() && e.isPrimary) { startY = e.clientY; dragged = false; } });
  node.addEventListener('pointermove', (e) => { if (startY !== null && Math.abs(e.clientY - startY) > 10) dragged = true; });
  const finish = (e) => {
    if (startY === null) return;
    const dy = e.clientY - startY;
    startY = null;
    if (Math.abs(dy) > 24) setSheet(dy < 0 ? 'open' : 'peek');
  };
  node.addEventListener('pointerup', finish);
  node.addEventListener('pointercancel', () => { startY = null; });
  // A drag that ends on a button must not also count as a tap on it.
  node.addEventListener('click', (e) => { if (dragged) { e.preventDefault(); e.stopImmediatePropagation(); dragged = false; } }, true);
}
dragSheet($('.dock-handle'));

// While a train is selected the map owns the screen: the page behind it must not scroll.
const lockPage = (on) => {
  document.documentElement.classList.toggle('map-locked', on);
  if (on) window.scrollTo(0, 0);
};

const tabs = [...document.querySelectorAll('.tabs [role="tab"]')];
tabs.forEach((tab) => tab.addEventListener('click', () => {
  tabs.forEach((t) => {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    $(`#${t.getAttribute('aria-controls')}`).hidden = !on;
  });
}));

// ---- live list -------------------------------------------------------------
function renderLiveList() {
  const rows = [];
  for (const [tid, status] of Object.entries(active)) {
    const train = net.trains[tid];
    const cls = classify(status);
    if (!train || cls.state === 'none' || cls.age > SHOW_MAX_AGE_MIN) continue;
    const pos = Math.min(status.position, train.r.length - 1);
    rows.push({ tid, train, cls, delay: computeDelay(train, pos, status.timestamp), speed: liveStatus(status) });
  }
  rows.sort((a, b) => a.cls.age - b.cls.age);
  const list = $('#liveList');
  list.replaceChildren(...rows.map(({ tid, train, cls, delay, speed }) => {
    const info = delayInfo(delay);
    const tag = cls.state === 'live'
      ? el('i', { class: `tag ${info.kind}`, text: info.label })
      : el('i', { class: 'tag stale', text: agoText(cls.age) });
    const first = shortName(stationName(net, train.r[0][0]));
    const last = shortName(stationName(net, train.r[train.r.length - 1][0]));
    const going = speed.state === 'stopped' ? 'stopped' : speedText(speed);
    const a = el('a', { href: `/train/${train.s}` },
      el('b', { text: /\((\d+)\)/.exec(train.n)?.[1] || tid }),
      el('span', { text: train.n.replace(/\s*\(\d+\)$/, '') },
        el('small', { text: going ? `${first} to ${last} · ${going}` : `${first} to ${last}` })), tag);
    a.addEventListener('click', (e) => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); selectTrain(tid); });
    return el('li', {}, a);
  }));
  const live = rows.filter((r) => r.cls.state === 'live').length;
  $('#liveCount').textContent = rows.length ? String(rows.length) : '';
  $('#liveHint').textContent = rows.length
    ? `${live} sharing a live position, ${rows.length - live} seen in the last few hours. Tap a train to fly to it.`
    : 'No trains are sharing a position right now. Popular trains are listed above.';
}

// ---- detail view -----------------------------------------------------------
function buildDetail(train, tid) {
  const first = train.r[0], last = train.r[train.r.length - 1];
  const number = /\((\d+)\)/.exec(train.n)?.[1] || tid;
  const name = train.n.replace(/\s*\(\d+\)$/, '');
  const root = el('div', {});
  root.innerHTML = `
    <div class="detail-head"><button class="btn" type="button" data-role="back">All trains</button>
      <span class="head-id"><b data-role="hnum"></b> <span data-role="hname"></span></span>
      <a data-role="page">Full page</a></div>
    <div class="detail-body">
      <article class="ticket">
        <div class="ticket-main"><p class="ticket-no" aria-hidden="true"></p><div><h1></h1><p class="ticket-route"></p></div></div>
        <div class="ticket-rest"><dl class="facts"></dl>
          <div class="ticket-foot"><ul class="days" aria-label="Weekly running days"></ul></div></div>
      </article>
      <section class="status" aria-live="polite">
        <div class="status-pill" data-role="pill" data-state="loading"><i></i><span>Checking live position</span><em data-role="speed" aria-live="off"></em></div>
        <div class="status-grid">
          <div><span class="k">Delay</span><b data-role="delay"></b></div>
          <div><span class="k">Next stop</span><b data-role="next"></b></div>
          <div><span class="k">Last seen</span><b data-role="seen"></b></div>
        </div>
      </section>
      <section class="band"><h2>Stops</h2>
        <table class="timetable"><thead><tr><th scope="col">Station</th><th scope="col">Time</th><th scope="col" class="eta-col">Expected</th></tr></thead><tbody></tbody></table>
      </section>
    </div>`;
  $('[data-role="page"]', root).href = `/train/${train.s}`;
  $('.ticket-no', root).textContent = number;
  $('[data-role="hnum"]', root).textContent = number;
  $('[data-role="hname"]', root).textContent = name;
  $('h1', root).textContent = name;
  $('.ticket-route', root).textContent = `${shortName(stationName(net, first[0]))} to ${shortName(stationName(net, last[0]))}`;
  const facts = [['Departs', fmt12(first[1])], ['Arrives', fmt12(last[1])], ['Stops', String(train.r.length)]];
  $('.facts', root).append(...facts.map(([k, v]) => el('div', {}, el('dt', { text: k }), el('dd', { text: v }))));
  const today = dhakaNow().day;
  $('.days', root).append(...['Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri'].map((d) =>
    el('li', { class: `${train.o.includes(d) ? 'off' : 'on'}${d === today ? ' today' : ''}`, text: d })));
  $('tbody', root).append(...train.r.map(([idx, mod], i) => el('tr', { 'data-i': i },
    el('th', { scope: 'row' }, el('a', { href: `/station/${net.stations[idx][3]}`, text: stationName(net, idx) }),
      i === 0 ? el('small', { text: 'Starts here' }) : i === train.r.length - 1 ? el('small', { text: 'Ends here' }) : null),
    el('td', { text: fmt12(mod) }), el('td', { class: 'eta' }))));
  $('[data-role="back"]', root).addEventListener('click', () => deselect());
  dragSheet($('.detail-head', root));
  return root;
}

function paintDetail() {
  if (!detailRoot || !selected) return;
  const train = net.trains[selected];
  const info = describeStatus(net, train, active[selected], livePos, live?.motions.get(selected));
  paintStatus(detailRoot, info);
  paintSpeed($('#hudSpeed'), info.live);
  paintTimetable($('.timetable', detailRoot), train, info);
}

async function selectTrain(tid, { push = true } = {}) {
  const train = net.trains[tid];
  if (!train || !live) return;
  selected = tid;
  livePos = null;
  let status = active[tid];
  if (!status || classify(status).state === 'none') {
    try { status = (await fetchJSON(`/api/train/${tid}`)).status; if (status) active[tid] = status; } catch { /* keep schedule only */ }
  }
  detailRoot = buildDetail(train, tid);
  dockDetail.replaceChildren(detailRoot);
  dockDetail.hidden = false;
  dock.dataset.view = 'detail';
  $('#dockList').hidden = true;
  hud.hidden = false;
  setSheet(mobile() ? 'peek' : 'open');
  lockPage(true);
  document.title = `${train.n} live location | Find My Train Bangladesh`;
  if (push) history.pushState({ train: tid }, '', `/?train=${train.s}`);
  paintDetail();
  live.select(tid, active[tid]);
  refreshSelected(tid);
}

// The single-train endpoint adds the 10-minute movement plan that the list endpoint leaves out.
async function refreshSelected(tid) {
  try {
    const { status } = await fetchJSON(`/api/train/${tid}`);
    if (!status || !status.timestamp || selected !== tid) return;
    if (!active[tid] || status.timestamp >= active[tid].timestamp) active[tid] = status;
    live.feed(tid, status);
    paintDetail();
  } catch { /* the regular poll will catch up */ }
}

function deselect({ push = true } = {}) {
  if (!selected) return;
  selected = null; detailRoot = null; livePos = null;
  dockDetail.hidden = true;
  dock.dataset.view = 'list';
  $('#dockList').hidden = false;
  hud.hidden = true;
  setSheet('open');
  lockPage(false);
  document.title = homeTitle;
  if (push) history.pushState({}, '', '/');
  live.deselect();
}

// ---- polling ---------------------------------------------------------------
async function poll() {
  if (document.hidden) return;
  try {
    const data = await fetchJSON('/api/activetrains');
    if (data.error) throw new Error(data.error);
    active = data;
    live?.setActive(active);
    renderLiveList();
    paintDetail();
    if (selected) refreshSelected(selected);   // the selected train also gets its movement plan
  } catch (err) {
    $('#liveHint').textContent = 'Live positions are not available right now. Retrying shortly.';
  }
}

// ---- boot ------------------------------------------------------------------
async function boot() {
  net = await loadNetwork(mapEl.dataset.network);
  live = new LiveMap({
    el: mapEl, net, mode: 'home',
    padding: () => (mobile() ? { top: 20, bottom: Math.round($('#stage').clientHeight * 0.6), left: 16, right: 16 } : { top: 40, bottom: 60, left: 470, right: 50 }),
    onSelect: (tid) => selectTrain(tid),
    onMotion: ({ tid, pos }) => { if (tid === selected) { livePos = pos; paintDetail(); } },
    onFollow: (on) => $('#hudFollow').setAttribute('aria-pressed', String(on)),
    onCamera: (name) => hud.querySelectorAll('[data-cam]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.cam === name))),
  });
  await live.init();
  await poll();
  setInterval(poll, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

  const wanted = new URLSearchParams(location.search).get('train');
  if (wanted) {
    const t = net.bySlug[wanted] || net.trains[wanted];
    if (t) selectTrain(t.id, { push: false });
  }
}

hud.querySelectorAll('[data-cam]').forEach((b) => b.addEventListener('click', () => live?.setCamera(b.dataset.cam)));
$('#hudFollow').addEventListener('click', () => {
  if (!live) return;
  if (live.following) live.setFollowing(false); else live.setCamera(live.camName);
});
$('#hudBack').addEventListener('click', () => deselect());
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && selected && !e.target.closest('input')) deselect(); });
window.addEventListener('popstate', () => {
  const wanted = new URLSearchParams(location.search).get('train');
  const t = wanted && (net?.bySlug[wanted] || net?.trains[wanted]);
  if (t) selectTrain(t.id, { push: false }); else deselect({ push: false });
});
window.addEventListener('train-pick', (e) => { const t = net?.bySlug[e.detail.slug]; if (t) selectTrain(t.id); });

boot().catch((err) => {
  mapEl.querySelector('.map-poster p').textContent = 'The live map could not load. The train and station pages still work.';
  console.error(err);
});
