// A stylised Bangladesh Railway intercity train as a MapLibre custom layer (three.js).
// Model units are metres; the layer scales everything up so the train reads at street zoom.
import * as THREE from 'https://unpkg.com/three@0.170.0/build/three.module.js';

const RAD = Math.PI / 180;
const W = 3.2;            // body width
const FLOOR = 1.1;        // underframe height above rail
const ROOF = 4.1;         // coach roof height
const COACH_LEN = 22;
const GAP = 0.6;
const LOCO_LEN = 19;

const C = {
  green: 0x0c6b49, deep: 0x08503a, cream: 0xe9eee6, red: 0xd93a2f, dark: 0x1b2420,
  roof: 0xaab5ae, amber: 0xf4b01c, glass: 0x1f3a4a, steel: 0x2b3430,
};

const mat = (color, extra = {}) => new THREE.MeshLambertMaterial({ color, ...extra });
const glow = (color) => new THREE.MeshBasicMaterial({ color });

function box(w, h, d, material, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  m.position.set(x, y, z);
  return m;
}

function coachTexture() {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 160;
  const g = c.getContext('2d');
  g.fillStyle = '#0C6B49'; g.fillRect(0, 0, 1024, 160);
  g.fillStyle = '#08503A'; g.fillRect(0, 0, 1024, 22);
  g.fillStyle = '#E9EEE6'; g.fillRect(0, 30, 1024, 70);
  for (let x = 30; x < 990; x += 86) {
    const grad = g.createLinearGradient(0, 40, 0, 92);
    grad.addColorStop(0, '#24475a'); grad.addColorStop(0.55, '#3f6a7e'); grad.addColorStop(1, '#f4d98a');
    g.fillStyle = grad; g.fillRect(x, 40, 62, 52);
  }
  g.fillStyle = '#F4B01C'; g.fillRect(0, 108, 1024, 8);
  g.fillStyle = '#D93A2F'; g.fillRect(0, 118, 1024, 10);
  g.fillStyle = '#08503A'; g.fillRect(0, 138, 1024, 22);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function glowTexture() {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 256;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 256, 0, 0);
  grad.addColorStop(0, 'rgba(255,236,170,0.5)');
  grad.addColorStop(1, 'rgba(255,236,170,0)');
  g.fillStyle = grad;
  g.beginPath(); g.moveTo(26, 256); g.lineTo(38, 256); g.lineTo(64, 0); g.lineTo(0, 0); g.closePath(); g.fill();
  return new THREE.CanvasTexture(c);
}

function wheels(group, zs, halfTrack = 1.2, radius = 0.55) {
  const geo = new THREE.CylinderGeometry(radius, radius, 0.22, 14);
  geo.rotateZ(Math.PI / 2);
  const m = mat(C.steel);
  for (const z of zs) for (const s of [-1, 1]) {
    const w = new THREE.Mesh(geo, m);
    w.position.set(s * halfTrack, radius, z);
    group.add(w);
  }
}

function bogie(group, z, axles) {
  group.add(box(2.5, 0.45, axles.length > 2 ? 4.6 : 3.2, mat(C.dark), 0, 0.85, z));
  wheels(group, axles.map((a) => z + a));
}

function buildLoco(material) {
  const g = new THREE.Group();
  const s = new THREE.Shape();
  s.moveTo(-LOCO_LEN, FLOOR); s.lineTo(0, FLOOR); s.lineTo(0, 3.5); s.lineTo(-9, 3.5);
  s.lineTo(-9, 4.9); s.lineTo(-15.5, 4.9); s.lineTo(-15.5, 3.5); s.lineTo(-LOCO_LEN, 3.5); s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, { depth: W, bevelEnabled: false });
  geo.translate(0, 0, -W / 2);
  geo.rotateY(Math.PI / 2); // shape x -> -z (front is z = 0), extrusion -> x
  g.add(new THREE.Mesh(geo, material));

  const cream = mat(C.cream), red = mat(C.red), glass = glow(0x9ec9dc);
  g.add(box(W + 0.12, 0.8, 0.7, red, 0, 1.55, 0.1));                   // pilot
  g.add(box(W + 0.05, 0.28, 9, cream, 0, 2.5, 4.5));                    // hood stripe (front)
  for (const sx of [-1, 1]) {
    g.add(box(0.05, 0.3, 17.5, cream, sx * (W / 2 + 0.01), 2.4, 9.6));  // side stripe
    g.add(box(0.05, 0.28, 17.5, mat(C.amber), sx * (W / 2 + 0.01), 2.05, 9.6));
    g.add(box(0.07, 0.8, 1.7, glass, sx * (W / 2 + 0.01), 4.25, 10.6)); // cab side windows
    g.add(box(0.07, 0.8, 1.7, glass, sx * (W / 2 + 0.01), 4.25, 13.6));
  }
  g.add(box(W - 0.5, 0.95, 0.07, glass, 0, 4.2, 8.96));                 // windscreen
  g.add(box(W - 0.2, 0.2, 0.1, red, 0, 3.62, 0.04));                    // nose cap
  g.add(box(0.9, 0.7, 0.45, glow(0xfff1b8), 0, 3.85, 0.1));             // headlight
  for (const sx of [-1, 1]) g.add(box(0.45, 0.45, 0.2, glow(0xffd479), sx * 1.15, 2.7, -0.05));
  g.add(box(1.8, 0.5, 3.4, mat(C.dark), 0, 3.75, 16.9));                // radiator housing
  const stack = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.34, 0.9, 10), mat(C.dark));
  stack.position.set(0, 3.95, 5.6); g.add(stack);
  g.add(box(W - 0.4, 0.14, 6, mat(C.roof), 0, 4.97, 12.25));            // cab roof

  bogie(g, 4.6, [-1.7, 0, 1.7]);
  bogie(g, 14.4, [-1.7, 0, 1.7]);
  return g;
}

function buildCoach(sideMat, roofMat, endMat, underMat) {
  const g = new THREE.Group();
  const h = ROOF - FLOOR;
  const body = new THREE.Mesh(new THREE.BoxGeometry(W, h, COACH_LEN), [sideMat, sideMat, roofMat, underMat, endMat, endMat]);
  body.position.y = FLOOR + h / 2;
  g.add(body);
  g.add(box(W - 0.6, 0.3, 4, mat(C.roof), 0, ROOF + 0.15, -5));        // roof equipment
  g.add(box(W - 0.6, 0.3, 4, mat(C.roof), 0, ROOF + 0.15, 5));
  g.add(box(W - 0.7, ROOF - FLOOR - 0.4, GAP + 0.5, mat(C.dark), 0, (FLOOR + ROOF) / 2, -COACH_LEN / 2 - GAP / 2)); // gangway to the car ahead
  bogie(g, -BOGIE, [-0.9, 0.9]);
  bogie(g, BOGIE, [-0.9, 0.9]);
  return g;
}

const BOGIE = 7.2;            // coach bogie centres sit this far either side of its middle
const LOCO_BOGIE = 4.9;       // locomotive bogie centres, either side of its middle (they are 4.6 and 14.4 from the nose)

// One car of the train. `shaker` carries the rumble; the shadow stays put on the ground.
function makeUnit(content, shift, length, span, centerFromNose) {
  const obj = new THREE.Group();
  const shaker = new THREE.Group();
  content.position.z = shift;
  shaker.add(content);
  obj.add(shaker);
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(W * 1.5, length + 0.8),
    new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.22, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.04;
  obj.add(shadow);
  return { obj, shaker, span, center: centerFromNose };
}

/** A locomotive and coaches as separate cars: each is placed on the track behind the one in front of it. */
export function buildTrain(coaches = 9) {
  const root = new THREE.Group();
  const units = [];

  const loco = buildLoco(mat(C.green));
  units.push(makeUnit(loco, -LOCO_LEN / 2, LOCO_LEN, LOCO_BOGIE, LOCO_LEN / 2));

  const beam = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 60),
    new THREE.MeshBasicMaterial({ map: glowTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  beam.rotation.x = -Math.PI / 2;
  beam.position.set(0, 0.12, -30);
  loco.add(beam);

  const tex = coachTexture();
  const side = new THREE.MeshLambertMaterial({ map: tex, emissive: 0x2a2a2a, emissiveMap: tex });
  const roofMat = mat(C.deep);
  const endMat = mat(C.dark);
  const under = mat(C.dark);

  let z = LOCO_LEN + GAP;
  for (let i = 0; i < coaches; i++) {
    units.push(makeUnit(buildCoach(side, roofMat, endMat, under), 0, COACH_LEN, BOGIE, z + COACH_LEN / 2));
    z += COACH_LEN + GAP;
  }
  for (const u of units) { u.obj.scale.set(1, 1, 1); root.add(u.obj); }
  root.userData.length = z;
  root.userData.units = units;
  return root;
}

const kmOf = (lat) => [111320 * Math.cos(lat * RAD), 110574];

/**
 * MapLibre custom layer that draws the train. setPose() gives the position of the nose; the path the
 * nose has travelled (the trail) is what the cars then follow, so the train bends round curves.
 */
export class TrainLayer {
  constructor({ scale = 2, cross = 2.5, minZoom = 12.3, coaches = 9 } = {}) {
    this.id = 'train3d';
    this.type = 'custom';
    this.renderingMode = '3d';
    this.scale = scale;
    this.cross = cross;
    this.minZoom = minZoom;
    this.coaches = coaches;
    this.pose = { lng: 90.4, lat: 23.8, bearing: 0 };
    this.visible = true;
    this.chain = [];        // trail points, nose first: [{lng, lat}]
    this.needsSeed = true;  // set when the nose jumps, so the owner can lay the cars out again
    this.speed = 0;         // m/s, set by the map; drives the shake
    this.shakeLevel = 0;    // eased 0..1 so the shake builds up and dies down instead of switching
    this.lastFrame = 0;
    this.calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  get lengthMeters() { return this.length * this.scale; }

  setSpeed(v) { this.speed = v; }

  /** Replace the trail with points laid out behind the nose (nose first). */
  seed(points) {
    this.chain = points.map((p) => ({ lng: p.lng, lat: p.lat }));
    this.needsSeed = false;
    this.map?.triggerRepaint();
  }

  /** Move the nose. Extends the trail as the train moves; flags a jump that the trail cannot follow. */
  setPose(pose) {
    this.pose = pose;
    const chain = this.chain;
    if (!chain.length) chain.push({ lng: pose.lng, lat: pose.lat });
    const head = chain[0];
    head.lng = pose.lng; head.lat = pose.lat;
    if (chain.length > 1) {
      const [kx, ky] = kmOf(pose.lat);
      const g = Math.hypot((head.lng - chain[1].lng) * kx, (head.lat - chain[1].lat) * ky);
      if (g > 30) this.needsSeed = true;
      else if (g >= 1.5) chain.splice(1, 0, { lng: head.lng, lat: head.lat });
    }
    this.map?.triggerRepaint();
  }

  /** Rumble and sway: the engine hums, every car rocks, and each one clacks over the rail joints in turn. */
  shake(t, dt) {
    const target = Math.min(1, this.speed / 6);
    this.shakeLevel += (target - this.shakeLevel) * Math.min(1, dt * 2.5);
    const k = this.shakeLevel * (this.calm ? 0.25 : 1);
    const idle = this.calm ? 0.03 : 0.12;      // a stopped diesel still idles
    this.units.forEach(({ shaker }, i) => {
      const engine = i === 0;
      const amp = engine ? Math.max(k, idle * (1 - this.shakeLevel)) : k;
      const ph = i * 1.9;
      const clack = Math.exp(-((t * 1.7 + i * 0.13) % 1) * 9);   // brief jolt, rippling down the train
      const rumble = engine ? Math.sin(t * 61) * 0.035 + Math.sin(t * 47 + 1) * 0.02 : Math.sin(t * 33 + ph) * 0.012;
      shaker.position.y = amp * (0.07 * (Math.sin(t * 17 + ph) * 0.6 + Math.sin(t * 29 + ph * 1.7) * 0.4) + rumble + 0.05 * clack);
      shaker.position.x = amp * (0.06 * Math.sin(t * 11 + ph * 2.3) + (engine ? Math.sin(t * 53) * 0.03 : 0));
      shaker.rotation.z = amp * (0.014 * Math.sin(t * 9 + ph * 1.3) + 0.006 * clack * (i % 2 ? 1 : -1));
      shaker.rotation.x = amp * 0.005 * Math.sin(t * 14 + ph);
    });
  }

  /** Put every car on the trail: each one sits between its two bogies, facing from the rear bogie to the front one. */
  arrange() {
    const { chain, pose, scale } = this;
    const [kx, ky] = kmOf(pose.lat);
    const need = (this.length + 4) * scale;
    // Distance of every trail point from the nose; points beyond the train's length are dropped.
    const cum = [0];
    let keep = chain.length;
    for (let i = 1; i < chain.length; i++) {
      cum.push(cum[i - 1] + Math.hypot((chain[i].lng - chain[i - 1].lng) * kx, (chain[i].lat - chain[i - 1].lat) * ky));
      if (cum[i] > need + 30) { keep = i + 1; break; }
    }
    chain.length = keep;
    const last = chain.length - 1;
    const back = (pose.bearing + 180) * RAD;
    const at = (s) => {
      if (chain.length === 1 || s >= cum[last]) {
        // Past the end of the trail: carry straight on in the direction the trail was heading.
        let dx = Math.sin(back), dy = Math.cos(back);
        if (last > 0) {
          const ex = (chain[last].lng - chain[last - 1].lng) * kx, ey = (chain[last].lat - chain[last - 1].lat) * ky;
          const l = Math.hypot(ex, ey);
          if (l > 0.01) { dx = ex / l; dy = ey / l; }
        }
        const over = s - cum[last];
        return [(chain[last].lng - chain[0].lng) * kx + dx * over, (chain[last].lat - chain[0].lat) * ky + dy * over];
      }
      let lo = 0, hi = last;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
      const f = (s - cum[lo]) / Math.max(1e-6, cum[hi] - cum[lo]);
      return [
        (chain[lo].lng - chain[0].lng) * kx + ((chain[hi].lng - chain[lo].lng) * kx) * f,
        (chain[lo].lat - chain[0].lat) * ky + ((chain[hi].lat - chain[lo].lat) * ky) * f,
      ];
    };
    let heading = pose.bearing;
    for (const u of this.units) {
      const centre = u.center * scale, span = u.span * scale;
      const f = at(Math.max(0, centre - span)), r = at(centre + span);
      const dx = f[0] - r[0], dy = f[1] - r[1];
      if (Math.hypot(dx, dy) > 0.05) heading = (Math.atan2(dx, dy) / RAD + 360) % 360;
      // East/north metres from the nose, as model units: +x east, -z north.
      u.obj.position.set((f[0] + r[0]) / 2 / scale, 0, -(f[1] + r[1]) / 2 / scale);
      u.obj.rotation.y = -heading * RAD;
      u.obj.scale.set(this.cross, this.cross, 1);
    }
  }

  onAdd(map, gl) {
    this.map = map;
    this.camera = new THREE.Camera();
    this.scene = new THREE.Scene();
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a9a90, 1.25));
    const sun = new THREE.DirectionalLight(0xfff4dc, 1.7);
    sun.position.set(-0.6, 1, 0.5);
    this.scene.add(sun);
    this.root = buildTrain(this.coaches);
    this.units = this.root.userData.units;
    this.length = this.root.userData.length;
    this.scene.add(this.root);
    this.rotX = new THREE.Matrix4().makeRotationAxis(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
  }

  render(_gl, matrix) {
    if (!this.visible || this.map.getZoom() < this.minZoom) return;
    const now = performance.now() / 1000;
    this.shake(now, Math.min(0.1, now - (this.lastFrame || now)));
    this.lastFrame = now;
    this.arrange();
    const { lng, lat } = this.pose;
    const mc = maplibregl.MercatorCoordinate.fromLngLat([lng, lat], 0);
    const s = mc.meterInMercatorCoordinateUnits() * this.scale;
    const l = new THREE.Matrix4()
      .makeTranslation(mc.x, mc.y, mc.z)
      .scale(new THREE.Vector3(s, -s, s))
      .multiply(this.rotX);
    this.camera.projectionMatrix = new THREE.Matrix4().fromArray(matrix).multiply(l);
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }

  onRemove() {
    this.renderer?.dispose();
  }
}
