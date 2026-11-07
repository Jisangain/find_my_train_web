// Dead reckoning for one selected train.
// The tracker reports a position every so often. We keep the last two sightings, work out the speed
// between them along the track, and keep the train moving at that speed until it is seen again.
// A new sighting re-aims the train and refreshes the speed; the small jump is eased out.
import { metersAtPos, posAtMeters, geoOf } from './core.js';

const MIN_GAP = 10;      // s: sightings closer than this are noise, not a speed
const MAX_GAP = 1800;    // s: sightings further apart say little about the speed now
const MAX_SPEED = 38;    // m/s (about 137 km/h): above this the data is wrong
const HORIZON = 300;     // s: keep moving this long after a sighting, then wait for the next
const EXPIRE = 720;      // s: a sighting older than this is stale, so do not move it at all
const EASE = 4;          // s: time constant for blending into a corrected position

export class Motion {
  constructor(net, train) {
    this.net = net;
    this.train = train;
    this.total = geoOf(net, train).total;
    this.last = null;      // {t, m}: newest sighting, seconds and metres along the track
    this.prev = null;      // the sighting before it
    this.speed = 0;        // m/s along the track
    this.offset = 0;       // metres still to blend out after a correction
    this.offsetAt = 0;
  }

  get ready() { return !!this.last; }

  /** Feed a {position, timestamp} sighting. Returns true if it changed what we believe. */
  push(sample, nowSec = Date.now() / 1000) {
    if (!sample || sample.timestamp === undefined || sample.position === undefined) return false;
    const t = Number(sample.timestamp);
    const m = metersAtPos(this.net, this.train, Number(sample.position));
    if (!Number.isFinite(t) || !Number.isFinite(m)) return false;

    if (this.last && t <= this.last.t) {
      // An older sighting only helps if we have no earlier one to measure a speed against.
      if (t < this.last.t && !this.prev && this.last.t - t >= MIN_GAP) {
        this.prev = { t, m };
        this.updateSpeed();
        return true;
      }
      return false;
    }

    const shown = this.last ? this.at(nowSec).m : null;
    if (this.last && t - this.last.t >= MIN_GAP) this.prev = this.last;
    this.last = { t, m };
    this.updateSpeed();
    if (shown !== null) {
      const jump = shown - this.raw(nowSec);
      this.offset = Math.abs(jump) < 2000 ? jump : 0;   // a huge jump is a real move, not noise
      this.offsetAt = nowSec;
    }
    return true;
  }

  updateSpeed() {
    const { last, prev } = this;
    if (!prev || !last) { this.speed = 0; return; }
    const dt = last.t - prev.t;
    if (dt < MIN_GAP || dt > MAX_GAP) { this.speed = 0; return; }
    this.speed = Math.max(0, Math.min(MAX_SPEED, (last.m - prev.m) / dt));
  }

  raw(nowSec) {
    const age = nowSec - this.last.t;
    const run = age <= EXPIRE ? Math.min(Math.max(age, 0), HORIZON) : 0;
    return Math.min(this.total, this.last.m + this.speed * run);
  }

  /** Estimated {m, pos, speed (m/s, 0 when waiting or still)} at a time in seconds. */
  at(nowSec = Date.now() / 1000) {
    if (!this.last) return null;
    const age = nowSec - this.last.t;
    const running = age >= 0 && age <= Math.min(HORIZON, EXPIRE);
    const m = Math.max(0, Math.min(this.total, this.raw(nowSec) + this.offset * Math.exp(-(nowSec - this.offsetAt) / EASE)));
    return { m, pos: posAtMeters(this.net, this.train, m), speed: running ? this.speed : 0 };
  }
}
