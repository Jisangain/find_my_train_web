// Live map engine: overview with moving train icons, plus a 3D follow view for one train.
import {
  SHOW_MAX_AGE_MIN, angleDelta, classify, computeDelay, delayInfo, el, hopLine, hopsOf, lerpAngle, liveStatus, locate,
  marksOf, posAtMeters, routeLine, speedText, splitRoute, stationLngLat, stationName,
} from './core.js';
import { Motion } from './motion.js';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const TWEEN_MS = 9000;
const SNAP_EVERY = 500;   // ms between re-aiming the selected train onto the rail
const LINES_EVERY = 1500; // ms between redrawing the done/todo route lines
const KIND_COLORS = { ontime: '#178A55', late: '#D93A2F', early: '#2F7FC0', stale: '#8B9890', none: '#8B9890' };
const BD_BOUNDS = [[87.9, 20.5], [92.8, 26.8]];
const CAMS = {
  front: { zoom: 17, pitch: 64, bearingOffset: 150, back: 0.2 },
  chase: { zoom: 16.8, pitch: 70, bearingOffset: 0, back: 0.06 },
  side: { zoom: 16.3, pitch: 58, bearingOffset: 90, back: 0.3 },
  aerial: { zoom: 14.6, pitch: 35, bearingOffset: 0, back: 0.2 },
};
const DEFAULT_CAM = 'front';
const RAD = Math.PI / 180;

const MAPLIBRE = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl';

/** Pages other than the home page load the map library only when the map is about to show. */
function ensureMapLibre() {
  if (window.maplibregl || document.querySelector('script[data-maplibre], script[src*="maplibre-gl"]')) return;
  document.head.append(el('link', { rel: 'stylesheet', href: `${MAPLIBRE}.css` }));
  document.head.append(el('script', { src: `${MAPLIBRE}.js`, 'data-maplibre': '' }));
}

function whenMapLibre() {
  ensureMapLibre();
  return new Promise((resolve, reject) => {
    let tries = 0;
    (function check() {
      if (window.maplibregl) return resolve(window.maplibregl);
      if (++tries > 600) return reject(new Error('Map library did not load'));
      setTimeout(check, 50);
    })();
  });
}

async function buildStyle() {
  const style = await (await fetch(STYLE_URL)).json();
  for (const l of style.layers) {
    const p = l.paint || (l.paint = {});
    if (l.id === 'background') p['background-color'] = '#E1E9DE';
    else if (l.id === 'water') p['fill-color'] = '#A9C9DE';
    else if (l.id === 'park') p['fill-color'] = '#D3E4CC';
    else if (l.id === 'building-3d') { p['fill-extrusion-color'] = '#D3DAD0'; p['fill-extrusion-opacity'] = 0.92; }
    else if (/major_rail$/.test(l.id)) {
      p['line-color'] = '#44524A';
      p['line-width'] = ['interpolate', ['exponential', 1.4], ['zoom'], 4, 0.7, 9, 1.2, 13, 1.7, 16, 3, 19, 7];
    } else if (/major_rail_hatching$/.test(l.id)) {
      p['line-color'] = '#44524A';
    }
  }
  style.layers = style.layers.filter((l) => !/shield/.test(l.id));
  return style;
}

function drawTrainIcon(color) {
  const c = document.createElement('canvas');
  c.width = 84; c.height = 200;
  const g = c.getContext('2d');
  g.scale(2, 2);
  const car = (x, y, w, h, r, fill) => {
    g.beginPath(); g.roundRect(x, y, w, h, r);
    g.lineWidth = 4; g.strokeStyle = '#fff'; g.stroke();
    g.fillStyle = fill; g.fill();
    g.lineWidth = 1.2; g.strokeStyle = '#15201B'; g.stroke();
  };
  car(10, 70, 22, 28, 4, color);
  car(10, 39, 22, 28, 4, color);
  car(8, 2, 26, 34, 9, color);
  g.fillStyle = 'rgba(255,255,255,.7)';
  g.fillRect(14, 45, 14, 16); g.fillRect(14, 76, 14, 16);
  g.fillStyle = '#15201B'; g.beginPath(); g.roundRect(12, 8, 18, 8, 3); g.fill();
  g.fillStyle = '#F4B01C'; g.beginPath(); g.arc(13.5, 4.5, 1.8, 0, 7); g.arc(28.5, 4.5, 1.8, 0, 7); g.fill();
  g.fillStyle = '#fff'; g.fillRect(17, 22, 8, 3);
  return g.getImageData(0, 0, 84, 200);
}

function offsetPoint(lng, lat, bearing, meters) {
  const b = bearing * RAD;
  const dLat = (meters * Math.cos(b)) / 110574;
  const dLng = (meters * Math.sin(b)) / (111320 * Math.cos(lat * RAD));
  return [lng + dLng, lat + dLat];
}

function trainNumber(label) {
  const m = /\((\d+)\)\s*$/.exec(label);
  return m ? m[1] : '';
}

export class LiveMap {
  constructor({ el: container, net, mode = 'home', ids = null, padding, onSelect, onFollow, onCamera, onMotion }) {
    this.container = container;
    this.net = net;
    this.mode = mode;
    this.ids = ids ? new Set(ids) : null;
    this.getPadding = padding || (() => 40);
    this.onSelect = onSelect || (() => {});
    this.onFollow = onFollow || (() => {});
    this.onCamera = onCamera || (() => {});
    this.onMotion = onMotion || (() => {});
    this.motions = new Map();
    this.lastSnap = 0;
    this.lastLines = 0;
    this.lastTick = 0;
    this.entries = new Map();
    this.selected = null;
    this.following = false;
    this.bearingLock = true;
    this.camName = DEFAULT_CAM;
    this.camAnim = false;
    this.layer3d = null;
    this.layerPromise = null;
    this.lastPush = 0;
  }

  async init() {
    const maplibregl = await whenMapLibre();
    const style = await buildStyle();
    this.map = new maplibregl.Map({
      container: this.container, style, bounds: BD_BOUNDS, fitBoundsOptions: { padding: this.getPadding() },
      minZoom: 4.5, maxZoom: 19.5, maxPitch: 80, attributionControl: { compact: true },
    });
    const map = this.map;
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    // The base style references a few sprite icons that do not exist; give them blank pixels.
    map.on('styleimagemissing', (e) => { if (!map.hasImage(e.id)) map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array(4) }); });
    await new Promise((resolve) => map.once('load', resolve));

    for (const kind of Object.keys(KIND_COLORS)) map.addImage(`train-${kind}`, drawTrainIcon(KIND_COLORS[kind]), { pixelRatio: 2 });
    const empty = { type: 'FeatureCollection', features: [] };
    for (const id of ['trains', 'sel-line', 'sel-stations', 'sel-pass', 'area-lines', 'area-stations']) map.addSource(id, { type: 'geojson', data: empty });

    const fade = (v) => ['interpolate', ['linear'], ['zoom'], 12, v, 14, 0];
    const font = ['Noto Sans Bold'];
    map.addLayer({ id: 'area-lines', type: 'line', source: 'area-lines', layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#0C6B49', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 1.5, 12, 4], 'line-opacity': fade(0.5) } });
    map.addLayer({ id: 'sel-todo', type: 'line', source: 'sel-line', filter: ['==', ['get', 'part'], 'todo'],
      layout: { 'line-cap': 'butt' }, paint: { 'line-color': '#15201B', 'line-width': 2.5, 'line-dasharray': [1.5, 1.5], 'line-opacity': fade(0.85) } });
    map.addLayer({ id: 'sel-done', type: 'line', source: 'sel-line', filter: ['==', ['get', 'part'], 'done'],
      layout: { 'line-cap': 'round' }, paint: { 'line-color': '#0C6B49', 'line-width': 5, 'line-opacity': fade(1) } });
    for (const src of ['sel-stations', 'area-stations']) {
      map.addLayer({ id: `${src}-dot`, type: 'circle', source: src,
        paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 3.5, 12, 6], 'circle-color': ['case', ['get', 'passed'], '#0C6B49', '#FBFCFA'],
          'circle-stroke-color': '#15201B', 'circle-stroke-width': 2 } });
      map.addLayer({ id: `${src}-label`, type: 'symbol', source: src, minzoom: 7,
        layout: { 'text-field': ['get', 'name'], 'text-font': font, 'text-size': 12, 'text-anchor': 'top', 'text-offset': [0, 0.9], 'text-optional': true },
        paint: { 'text-color': '#15201B', 'text-halo-color': '#FBFCFA', 'text-halo-width': 2 } });
    }
    // Stations the train runs through without stopping: small and quiet, so the stops stay the landmarks.
    map.addLayer({ id: 'sel-pass-dot', type: 'circle', source: 'sel-pass', minzoom: 9,
      paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 2, 14, 4], 'circle-color': ['case', ['get', 'passed'], '#8FB7A5', '#FBFCFA'],
        'circle-stroke-color': '#5B6B62', 'circle-stroke-width': 1.2 } });
    map.addLayer({ id: 'sel-pass-label', type: 'symbol', source: 'sel-pass', minzoom: 11,
      layout: { 'text-field': ['get', 'name'], 'text-font': font, 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 0.8], 'text-optional': true },
      paint: { 'text-color': '#5B6B62', 'text-halo-color': '#FBFCFA', 'text-halo-width': 2 } });
    map.addLayer({ id: 'trains-ring', type: 'circle', source: 'trains', filter: ['==', ['get', 'sel'], 1],
      paint: { 'circle-radius': 26, 'circle-color': 'rgba(244,176,28,.25)', 'circle-stroke-color': '#F4B01C', 'circle-stroke-width': 2.5,
        'circle-opacity': ['interpolate', ['linear'], ['zoom'], 10.5, 1, 12, 0], 'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 10.5, 1, 12, 0] } });
    map.addLayer({ id: 'trains', type: 'symbol', source: 'trains',
      layout: { 'icon-image': ['concat', 'train-', ['get', 'kind']], 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map',
        'icon-pitch-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 5, 0.26, 8, 0.4, 11, 0.58, 14, 0.75] } });
    map.addLayer({ id: 'trains-label', type: 'symbol', source: 'trains', minzoom: 7.2,
      layout: { 'text-field': ['get', 'num'], 'text-font': font, 'text-size': 11, 'text-offset': [0, 2.1], 'text-anchor': 'top', 'text-optional': true },
      paint: { 'text-color': '#15201B', 'text-halo-color': '#FBFCFA', 'text-halo-width': 2 } });

    this.railLayerIds = map.getStyle().layers.filter((l) => /major_rail$/.test(l.id)).map((l) => l.id);
    this.popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 18, maxWidth: '260px' });

    map.on('click', 'trains', (e) => { const f = e.features[0]; if (f) this.onSelect(f.properties.id); });
    map.on('mousemove', 'trains', (e) => {
      map.getCanvas().style.cursor = 'pointer';
      const f = e.features[0];
      if (!f) return;
      const entry = this.entries.get(f.properties.id);
      const node = el('div', {}, el('b', { text: this.net.trains[f.properties.id].n }), el('small', { text: entry ? this.describe(entry) : '' }));
      this.popup.setLngLat(e.lngLat).setDOMContent(node).addTo(map);
    });
    map.on('mouseleave', 'trains', () => { map.getCanvas().style.cursor = ''; this.popup.remove(); });

    // Manual camera input stops the automatic follow behaviour it would otherwise fight.
    map.on('dragstart', (e) => { if (e.originalEvent && this.following) this.setFollowing(false); });
    map.on('rotatestart', (e) => { if (e.originalEvent) this.bearingLock = false; });
    map.on('pitchstart', (e) => { if (e.originalEvent) this.camAnim = false; });
    map.on('zoomstart', (e) => { if (e.originalEvent) this.camAnim = false; });

    if (this.mode === 'home') this.setArea({ lines: this.networkSegments() });
    this.container.classList.add('ready');
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.loop(); });
    this.loop();
    return this;
  }

  /** Every hop of every route, once each, for the national overview. */
  networkSegments() {
    const seen = new Set();
    const lines = [];
    for (const train of Object.values(this.net.trains)) {
      for (const hop of hopsOf(this.net, train)) {
        const a = hop.from.node, b = hop.to.node;
        if (a === b) continue;
        const key = a < b ? `${a}-${b}` : `${b}-${a}`;
        if (seen.has(key)) continue;
        seen.add(key);
        lines.push(hopLine(this.net, hop));
      }
    }
    return lines;
  }

  describe(entry) {
    const info = classify(entry.status);
    const d = delayInfo(entry.delay);
    const speed = liveStatus(entry.status);
    const going = speed.state === 'stopped' ? 'stopped' : speedText(speed);
    return info.state === 'live' ? (going ? `${d.label} · ${going}` : d.label) : `Last seen ${info.age} min ago`;
  }

  // ---- data -----------------------------------------------------------
  setActive(active) {
    const now = performance.now();
    const seen = new Set();
    for (const [tid, status] of Object.entries(active || {})) {
      if (this.ids && !this.ids.has(tid)) continue;
      const cls = classify(status);
      if (cls.state === 'none' || (cls.age > SHOW_MAX_AGE_MIN && tid !== this.selected)) continue;
      // The selected train is fed through feed(), with the plan the single-train endpoint adds.
      if (tid === this.selected && this.motions.has(tid)) { seen.add(tid); continue; }
      if (this.upsert(tid, status, now)) seen.add(tid);
    }
    for (const tid of [...this.entries.keys()]) {
      if (!seen.has(tid) && tid !== this.selected) this.entries.delete(tid);
    }
    this.dirty = true;
    this.refreshSelectionLines();
  }

  /** Add or update one train from a status object; returns false if it has no usable position. */
  upsert(tid, status, now = performance.now()) {
    const train = this.net.trains[tid];
    const cls = classify(status);
    if (!train || cls.state === 'none') return false;
    const pos = Math.max(0, Math.min(status.position, train.r.length - 1));
    const raw = locate(this.net, train, pos);
    const delay = computeDelay(train, pos, status.timestamp);
    const kind = cls.state === 'stale' ? 'stale' : delayInfo(delay).kind;
    const entry = this.entries.get(tid) || { cur: { ...raw } };
    entry.status = status; entry.pos = pos; entry.raw = raw; entry.delay = delay; entry.kind = kind;
    if (tid === this.selected) {
      // The selected train is driven by its estimated motion; a fresh sighting only corrects it.
      const motion = this.motionFor(tid);
      motion.push(status);
      this.entries.set(tid, entry);
      if (!entry.t1) { entry.from = { ...entry.cur }; entry.to = { ...entry.cur }; entry.t0 = now; entry.t1 = now + 1; }
      this.lastSnap = 0;
      return true;
    }
    entry.from = { ...entry.cur };
    entry.to = tid === this.selected ? this.snapped(raw) : raw;
    entry.t0 = now;
    entry.t1 = now + TWEEN_MS;
    this.entries.set(tid, entry);
    return true;
  }

  motionFor(tid) {
    let m = this.motions.get(tid);
    if (!m) { m = new Motion(this.net, this.net.trains[tid]); this.motions.set(tid, m); }
    return m;
  }

  /** Add a newer sighting for the selected train (for example from the single-train endpoint). */
  feed(tid, status) {
    if (!status || !status.timestamp) return;
    if (this.upsert(tid, status)) this.dirty = true;
  }

  // ---- rail snapping --------------------------------------------------
  railFeatures() {
    const map = this.map;
    if (!map || map.getZoom() < 12 || !this.railLayerIds.length) return null;
    return map.queryRenderedFeatures({ layers: this.railLayerIds });
  }

  snapped(raw, feats = this.railFeatures(), maxMeters = 2500) {
    if (!feats) return raw;
    const kx = 111320 * Math.cos(raw.lat * RAD), ky = 110574;
    let best = null;
    for (const f of feats) {
      if (f.properties.class !== 'rail' || f.properties.service) continue;
      const lines = f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates];
      for (const line of lines) {
        for (let i = 0; i < line.length - 1; i++) {
          const ax = (line[i][0] - raw.lng) * kx, ay = (line[i][1] - raw.lat) * ky;
          const bx = (line[i + 1][0] - raw.lng) * kx, by = (line[i + 1][1] - raw.lat) * ky;
          const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
          if (!len2) continue;
          const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
          const px = ax + dx * t, py = ay + dy * t, d = px * px + py * py;
          if (!best || d < best.d) best = { d, lng: raw.lng + px / kx, lat: raw.lat + py / ky, brg: (Math.atan2(dx, dy) / RAD + 360) % 360 };
        }
      }
    }
    if (!best || Math.sqrt(best.d) > maxMeters) return raw;
    let bearing = best.brg;
    if (Math.abs(angleDelta(bearing, raw.bearing)) > 90) bearing = (bearing + 180) % 360;
    return { lng: best.lng, lat: best.lat, bearing };
  }

  /** Where the selected train is estimated to be `ahead` seconds from now, snapped to the rail. */
  aimAt(tid, ahead = 0) {
    const entry = this.entries.get(tid);
    const mo = this.motions.get(tid);
    const est = mo && mo.at(Date.now() / 1000 + ahead, true);
    const raw = est ? locate(this.net, this.net.trains[tid], est.pos) : entry.raw;
    return this.snapped(raw);
  }

  resnap() {
    this.lastSnap = 0;
  }

  /**
   * Lay the train out behind its head along the route, on the rails once they are drawn, so the cars
   * start on the track instead of in a straight line. From then on they follow the head's own path.
   */
  seedTrail() {
    const tid = this.selected, layer = this.layer3d;
    const mo = tid && this.motions.get(tid), entry = tid && this.entries.get(tid);
    if (!mo || !mo.ready || !layer || !entry) return;
    const train = this.net.trains[tid];
    const est = mo.at(Date.now() / 1000, true);
    const feats = this.railFeatures();
    const STEP = 6, reach = layer.lengthMeters + 60;
    const kx = 111320 * Math.cos(entry.cur.lat * RAD), ky = 110574;
    const gap = (a, b) => Math.hypot((a.lng - b.lng) * kx, (a.lat - b.lat) * ky);
    const here = locate(this.net, train, est.pos);
    const pts = [{ lng: entry.cur.lng, lat: entry.cur.lat }];
    let prev = pts[0];
    let off = { lng: entry.cur.lng - here.lng, lat: entry.cur.lat - here.lat };   // how far the rails sit from the straight route
    for (let d = STEP; d <= reach && est.m - d > 0; d += STEP) {
      const raw = locate(this.net, train, posAtMeters(this.net, train, est.m - d));
      // The route is only an approximation of the rails, so carry the head's own offset to them back along it.
      let pt = { lng: raw.lng + off.lng, lat: raw.lat + off.lat };
      const snap = feats ? this.snapped(raw, feats, 400) : raw;
      // A rail point is only trusted where it agrees with that (no hopping to a neighbouring track).
      if (snap !== raw && gap(snap, pt) <= 8 && gap(snap, prev) <= STEP * 2) {
        pt = { lng: snap.lng, lat: snap.lat };
        off = { lng: (off.lng + (pt.lng - raw.lng)) / 2, lat: (off.lat + (pt.lat - raw.lat)) / 2 };
      }
      pts.push(pt);
      prev = pt;
    }
    // The cars start behind the nose: drop any sample that landed ahead of it (the nose lags the estimate a little).
    const fwd = [Math.sin(entry.cur.bearing * RAD), Math.cos(entry.cur.bearing * RAD)];
    while (pts.length > 1 && ((pts[1].lng - pts[0].lng) * kx * fwd[0] + (pts[1].lat - pts[0].lat) * ky * fwd[1]) > -1) pts.splice(1, 1);
    layer.seed(pts);
    this.trailOnRails = !!feats;
  }

  // ---- selection ------------------------------------------------------
  async ensure3D() {
    if (this.layer3d) return this.layer3d;
    this.layerPromise ??= import('./train3d.js').then(({ TrainLayer }) => {
      this.layer3d = new TrainLayer();
      this.map.addLayer(this.layer3d);
      this.layer3d.visible = false;
      return this.layer3d;
    });
    return this.layerPromise;
  }

  /** Highlight a train and fly into the 3D view when it has a position. */
  async select(tid, status) {
    const train = this.net.trains[tid];
    if (!train) return;
    this.selected = tid;
    this.trailOnRails = false;
    this.camName = DEFAULT_CAM;
    this.onCamera(DEFAULT_CAM);
    if (status) this.upsert(tid, status);
    const entry = this.entries.get(tid);
    if (entry) {
      // Start the 3D train where it should be right now, not where it was last seen.
      const here = this.aimAt(tid, 0);
      entry.cur = { ...here }; entry.from = { ...here }; entry.to = { ...here };
      const est = this.motions.get(tid)?.at();
      if (est) entry.pos = est.pos;
    }
    this.map.setFilter('trains-ring', ['==', ['get', 'id'], tid]);
    this.setStations('sel-stations', train, entry ? entry.pos : -1);
    this.refreshSelectionLines();
    this.dirty = true;

    if (!entry) {
      this.fit(routeLine(this.net, train));
      return;
    }
    const layer = await this.ensure3D();
    layer.visible = true;
    this.seedTrail();
    this.map.setFilter('trains', ['!=', ['get', 'id'], tid]);
    this.map.setFilter('trains-label', ['!=', ['get', 'id'], tid]);
    const cam = CAMS[DEFAULT_CAM];
    const lenM = layer.lengthMeters;
    // Aim for where the train will be when the camera gets there.
    const dest = this.aimAt(tid, 3.8);
    const [clng, clat] = offsetPoint(dest.lng, dest.lat, dest.bearing, -cam.back * lenM);
    this.following = false;
    this.map.flyTo({ center: [clng, clat], zoom: cam.zoom + this.zoomAdjust(), pitch: cam.pitch, bearing: (dest.bearing + cam.bearingOffset) % 360, duration: 3800, curve: 1.6, essential: true });
    this.map.once('moveend', () => {
      if (this.selected !== tid) return;
      this.resnap();
      this.setFollowing(true);
      this.bearingLock = true;
      this.camAnim = false;
    });
  }

  deselect() {
    this.selected = null;
    this.following = false;
    this.camAnim = false;
    if (this.layer3d) this.layer3d.visible = false;
    this.map.setFilter('trains', null);
    this.map.setFilter('trains-label', null);
    this.map.setFilter('trains-ring', ['==', ['get', 'id'], '']);
    this.map.getSource('sel-line').setData({ type: 'FeatureCollection', features: [] });
    this.map.getSource('sel-stations').setData({ type: 'FeatureCollection', features: [] });
    this.map.getSource('sel-pass').setData({ type: 'FeatureCollection', features: [] });
    this.layer3d?.setSpeed(0);
    this.map.flyTo({ ...this.overviewView(), duration: 1800, essential: true });
    this.onFollow(false);
  }

  overviewView() {
    const cam = this.map.cameraForBounds(BD_BOUNDS, { padding: this.getPadding() });
    return { center: cam.center, zoom: cam.zoom, pitch: 0, bearing: 0 };
  }

  setCamera(name) {
    if (!CAMS[name]) return;
    this.camName = name;
    this.camAnim = true;
    this.bearingLock = true;
    this.setFollowing(true);
    this.onCamera(name);
  }

  setFollowing(on) {
    this.following = on;
    this.onFollow(on);
    if (on && this.selected) this.camAnim = this.camAnim || false;
  }

  // ---- drawing helpers ------------------------------------------------
  setStations(sourceId, train, pos) {
    const features = train.r.map(([idx], i) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: stationLngLat(this.net, idx) },
      properties: { name: stationName(this.net, idx).replace(/ \(.*/, ''), passed: pos >= 0 && i <= Math.floor(pos) },
    }));
    this.map.getSource(sourceId).setData({ type: 'FeatureCollection', features });
    if (sourceId === 'sel-stations') this.setPasses(train, pos);
  }

  /** Stations on the way where the train does not stop. */
  setPasses(train, pos) {
    const features = marksOf(this.net, train).filter((p) => p.kind === 0).map((p) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      properties: { name: stationName(this.net, p.node).replace(/ \(.*/, ''), passed: pos >= 0 && p.pos <= pos },
    }));
    this.map.getSource('sel-pass').setData({ type: 'FeatureCollection', features });
  }

  refreshSelectionLines() {
    if (!this.selected) return;
    const entry = this.entries.get(this.selected);
    const train = this.net.trains[this.selected];
    if (!train) return;
    const features = [];
    if (entry) {
      const { done, todo } = splitRoute(this.net, train, entry.pos);
      features.push({ type: 'Feature', properties: { part: 'done' }, geometry: { type: 'LineString', coordinates: done } });
      features.push({ type: 'Feature', properties: { part: 'todo' }, geometry: { type: 'LineString', coordinates: todo } });
      this.setStations('sel-stations', train, entry.pos);
    } else {
      features.push({ type: 'Feature', properties: { part: 'todo' }, geometry: { type: 'LineString', coordinates: routeLine(this.net, train) } });
    }
    this.map.getSource('sel-line').setData({ type: 'FeatureCollection', features });
  }

  setArea({ lines = [], stations = [] }) {
    this.map.getSource('area-lines').setData({
      type: 'FeatureCollection',
      features: lines.map((coordinates) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } })),
    });
    this.map.getSource('area-stations').setData({
      type: 'FeatureCollection',
      features: stations.map((s) => ({ type: 'Feature', properties: { name: s.name, passed: !!s.strong }, geometry: { type: 'Point', coordinates: s.lngLat } })),
    });
  }

  fit(coords, options = {}) {
    if (!coords.length) return;
    const b = coords.reduce((acc, c) => [[Math.min(acc[0][0], c[0]), Math.min(acc[0][1], c[1])], [Math.max(acc[1][0], c[0]), Math.max(acc[1][1], c[1])]],
      [[180, 90], [-180, -90]]);
    this.map.fitBounds(b, { padding: this.getPadding(), maxZoom: 12, duration: 1500, pitch: 0, bearing: 0, ...options });
  }

  // ---- animation loop -------------------------------------------------
  loop() {
    if (this.running) return;
    this.running = true;
    const frame = (now) => {
      if (document.hidden) { this.running = false; return; }
      this.step(now);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  /** Move the selected train along the track at its estimated speed. */
  drive(sel, motion, now) {
    const sec = Date.now() / 1000;
    const est = motion.at(sec);
    sel.pos = est.pos;
    sel.speed = est.speed;
    const layer = this.layer3d;
    if (layer && layer.visible && !this.trailOnRails && this.map.getZoom() >= 12) {
      // The rails are drawn from here on. Put the head on them in one step, so the cars never see a sideways slide.
      const here = this.snapped(locate(this.net, this.net.trains[this.selected], est.pos));
      sel.cur = { ...here }; sel.from = { ...here }; sel.to = { ...here }; sel.t0 = now; sel.t1 = now + 1;   // a zero-length tween would divide by zero
      this.lastSnap = now;
      this.seedTrail();
    } else if (layer && layer.visible && layer.needsSeed) {
      this.seedTrail();
    }
    if (now - this.lastSnap >= SNAP_EVERY) {
      this.lastSnap = now;
      const ahead = motion.at(sec + SNAP_EVERY / 1000, true);
      sel.raw = locate(this.net, this.net.trains[this.selected], ahead.pos);
      sel.from = { ...sel.cur };
      sel.to = this.snapped(sel.raw);
      sel.t0 = now;
      sel.t1 = now + SNAP_EVERY;
    }
    if (now - this.lastLines >= LINES_EVERY) {
      this.lastLines = now;
      this.refreshSelectionLines();
    }
    if (now - this.lastTick >= 1000) {
      this.lastTick = now;
      this.onMotion({ tid: this.selected, pos: est.pos, speed: est.speed });
    }
  }

  step(now) {
    const picked = this.selected && this.entries.get(this.selected);
    const motion = picked && this.motions.get(this.selected);
    if (picked && motion && motion.ready) this.drive(picked, motion, now);
    let moving = false;
    for (const e of this.entries.values()) {
      const t = Math.min(1, Math.max(0, (now - e.t0) / (e.t1 - e.t0)));
      if (t < 1 || e.settled !== true) moving = true;
      e.cur.lng = e.from.lng + (e.to.lng - e.from.lng) * t;
      e.cur.lat = e.from.lat + (e.to.lat - e.from.lat) * t;
      e.cur.bearing = lerpAngle(e.from.bearing, e.to.bearing, t);
      e.settled = t >= 1;
    }
    if ((moving || this.dirty) && now - this.lastPush > 60) {
      this.lastPush = now;
      this.dirty = false;
      const features = [];
      for (const [id, e] of this.entries) {
        features.push({
          type: 'Feature', geometry: { type: 'Point', coordinates: [e.cur.lng, e.cur.lat] },
          properties: { id, num: trainNumber(this.net.trains[id].n), kind: e.kind, bearing: e.cur.bearing },
        });
      }
      this.map.getSource('trains').setData({ type: 'FeatureCollection', features });
    }

    const sel = this.selected && this.entries.get(this.selected);
    if (sel && this.layer3d && this.layer3d.visible) {
      this.layer3d.setSpeed(sel.speed || 0);
      this.layer3d.setPose(sel.cur);
      if (this.following) this.followCamera(sel);
    }
  }

  /** Narrow map panes need to sit further back to keep the train in frame. */
  zoomAdjust() {
    return this.container.clientWidth < 700 ? -0.8 : 0;
  }

  followCamera(sel) {
    const map = this.map;
    const cam = CAMS[this.camName];
    const lenM = this.layer3d.lengthMeters;
    const targetBearing = (sel.cur.bearing + cam.bearingOffset) % 360;
    const center = offsetPoint(sel.cur.lng, sel.cur.lat, sel.cur.bearing, -cam.back * lenM);
    const opts = { center };
    if (this.bearingLock) opts.bearing = lerpAngle(map.getBearing(), targetBearing, 0.06);
    if (this.camAnim) {
      const z = map.getZoom(), p = map.getPitch();
      const targetZoom = cam.zoom + this.zoomAdjust();
      opts.zoom = z + (targetZoom - z) * 0.07;
      opts.pitch = p + (cam.pitch - p) * 0.07;
      if (Math.abs(targetZoom - z) < 0.02 && Math.abs(cam.pitch - p) < 0.3) this.camAnim = false;
    }
    map.jumpTo(opts);
  }
}
