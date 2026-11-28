// Where the selected train is right now, between the occasional position fixes the tracker gives.
// Same model as the Android app (lib/services/train_motion.dart):
//  * Plan (preferred): the backend sends, with each fix, where the train is expected over the next
//    ~10 minutes as [position, seconds after the fix]. It slows into stations and stands there.
//    For the first ~30 s the train eases from its own speed into the plan.
//  * Dead reckoning (no plan): the backend's speed for at most 2 minutes, never past the next stop.
//  * A new fix that disagrees with what is shown moves the train right away; only jitter-sized
//    differences (under 50 m) are blended in.
// Everything is in metres along the train's route, so the motion follows the curves of the track.
import { metersAtPos, posAtMeters, geoOf } from './core.js';

const MAX_EXTRAP = 120;   // s of dead reckoning after a fix
const STALE = 300;        // s after which a fix with no plan is treated as old
const BLEND = 30;         // s over which the train eases from its own speed into the plan
const JITTER = 50;        // m: smaller differences between fix and screen are blended
const JITTER_TAU = 0.5;   // s
const MIN_SPEED = 0.8;    // m/s (about 3 km/h)
const MAX_SPEED = 40;     // m/s: faster than this is bad data
const WINDOW = 10;        // s either side of now to average the shown speed over (the app uses the same)

export class Motion {
  constructor(net, train) {
    this.net = net;
    this.train = train;
    this.total = geoOf(net, train).total;
    this.stops = train.r.map((_, i) => metersAtPos(net, train, i));   // metres at each timetable stop
    this.fix = null;      // {t, m}: seconds and metres along the route
    this.speed = null;    // m/s as reported, or measured between fixes when the backend sends none
    this.plan = null;     // [{t, d}] seconds after the fix, metres along the route
    this.corr = 0;        // metres still to blend out
    this.corrAt = 0;
    this.lastShown = null;
  }

  get ready() { return !!this.fix; }
  get last() { return this.fix; }

  /** Feed a status {position, timestamp, speed_kmh?, plan?}. Returns true if anything changed. */
  push(sample, nowSec = Date.now() / 1000) {
    if (!sample || sample.timestamp === undefined || sample.position === undefined) return false;
    const t = Number(sample.timestamp);
    const m = metersAtPos(this.net, this.train, Number(sample.position));
    if (!Number.isFinite(t) || !Number.isFinite(m)) return false;
    const reported = Number.isFinite(sample.speed_kmh) ? Math.min(MAX_SPEED, Math.max(0, sample.speed_kmh) / 3.6) : null;
    const fix = this.fix;
    if (fix && t < fix.t) return false;

    const shownBefore = fix ? this.shown(nowSec) : null;
    if (fix && t === fix.t) {
      // The same sighting again, possibly with the speed or plan the first copy lacked.
      const gotSpeed = reported !== null && reported !== this.speed;
      const gotPlan = !!sample.plan && !this.plan;
      if (!gotSpeed && !gotPlan) return false;
      if (reported !== null) this.speed = reported;
      if (sample.plan) this.plan = this.planToMeters(sample.plan, m);
    } else {
      if (reported !== null) {
        this.speed = reported;
      } else if (fix) {
        const dt = t - fix.t;
        if (dt >= 5 && dt <= 600) {
          const measured = Math.max(0, m - fix.m) / dt;
          if (measured < MAX_SPEED) {
            const alpha = 1 - Math.exp(-dt / 30);
            this.speed = this.speed === null ? measured : this.speed + alpha * (measured - this.speed);
          }
        } else if (dt > 600) {
          this.speed = null;
        }
      }
      this.fix = { t, m };
      this.plan = this.planToMeters(sample.plan, m);
    }

    if (shownBefore === null) { this.corr = 0; this.lastShown = null; return true; }
    const diff = shownBefore - this.raw(nowSec);
    if (Math.abs(diff) > JITTER) { this.corr = 0; this.lastShown = null; }
    else { this.corr = diff; this.corrAt = nowSec; }
    return true;
  }

  planToMeters(plan, fixM) {
    if (!Array.isArray(plan) || plan.length < 2) return null;
    const origin = metersAtPos(this.net, this.train, Number(plan[0][0]));
    let last = fixM;
    const out = [];
    for (const [pos, secs] of plan) {
      const p = Number(pos), s = Number(secs);
      if (!Number.isFinite(p) || !Number.isFinite(s)) return null;
      // Re-anchor on our own fix so rounding differences cannot shift the whole plan.
      last = Math.max(last, fixM + (metersAtPos(this.net, this.train, p) - origin));
      out.push({ t: s, d: Math.min(last, this.total) });
    }
    return out;
  }

  get horizon() { return this.plan ? this.plan[this.plan.length - 1].t : MAX_EXTRAP; }

  nextStop(m) {
    for (const s of this.stops) if (s > m + 20) return s;
    return null;
  }

  /** Metres along the route with no correction applied. */
  raw(nowSec) {
    const { fix } = this;
    const age = nowSec - fix.t;
    if (age < 0) return fix.m;
    if (this.plan) {
      const planned = this.planAt(age);
      const v = this.speed;
      if (v === null || age > 6 * BLEND) return planned;
      let own = fix.m + v * age;
      const next = this.nextStop(fix.m);
      if (next !== null) own = Math.min(own, next);
      const w = Math.exp(-age / BLEND);
      return Math.min(w * own + (1 - w) * planned, this.total);
    }
    const v = this.speed;
    if (v === null || v < MIN_SPEED || age > STALE) return fix.m;
    let d = fix.m + v * Math.min(age, MAX_EXTRAP);
    const next = this.nextStop(fix.m);
    if (next !== null) d = Math.min(d, next);
    return Math.min(d, this.total);
  }

  planAt(seconds) {
    const plan = this.plan;
    if (seconds <= plan[0].t) return plan[0].d;
    for (let i = 1; i < plan.length; i++) {
      const a = plan[i - 1], b = plan[i];
      if (seconds <= b.t) return b.t > a.t ? a.d + (b.d - a.d) * (seconds - a.t) / (b.t - a.t) : b.d;
    }
    return plan[plan.length - 1].d;
  }

  shown(nowSec) {
    const c = this.corr ? this.corr * Math.exp(-(nowSec - this.corrAt) / JITTER_TAU) : 0;
    return Math.max(0, Math.min(this.total, this.raw(nowSec) + (Math.abs(c) < 0.3 ? 0 : c)));
  }

  /** The train is still being moved by prediction (a fix this old would otherwise hold still). */
  moving(nowSec) {
    if (!this.fix) return false;
    const age = nowSec - this.fix.t;
    if (age < 0) return false;
    if (this.plan) return age <= this.horizon;
    return age <= MAX_EXTRAP && (this.speed || 0) >= MIN_SPEED;
  }

  /**
   * The speed shown for the train, km/h (the app's displaySpeedKmh): the average over the ~20 s of predicted
   * motion around now, so it agrees with the map, 0 while the plan holds the train at a station and its usual
   * pace once it moves on. Outside the prediction it is the last reported speed, null if there never was one.
   */
  displayKmh(nowSec = Date.now() / 1000) {
    if (!this.fix) return null;
    const reported = this.speed === null ? null : this.speed * 3.6;
    if (!this.plan && this.speed === null) return reported;
    const age = nowSec - this.fix.t, horizon = this.horizon;
    if (age < 0 || age >= horizon) return reported;
    const from = Math.max(0, age - WINDOW), to = Math.min(horizon, age + WINDOW);
    if (to - from < 1) return reported;
    const kmh = ((this.raw(this.fix.t + to) - this.raw(this.fix.t + from)) / (to - from)) * 3.6;
    if (!Number.isFinite(kmh)) return reported;
    return kmh < 1 ? 0 : kmh;
  }

  /** {m, pos, speed}: metres along the route, stop-index position, and speed in m/s of the shown motion. */
  at(nowSec = Date.now() / 1000, peek = false) {
    if (!this.fix) return null;
    let m = this.shown(nowSec);
    if (!peek) {   // a look at another moment must not disturb the no-flicker memory
      if (this.lastShown !== null && m < this.lastShown && this.lastShown - m < JITTER) m = this.lastShown;
      this.lastShown = m;
    }
    let speed = 0;
    if (this.moving(nowSec)) {
      const age = nowSec - this.fix.t;
      const from = Math.max(0, age - WINDOW), to = Math.min(this.horizon, age + WINDOW);
      const base = (t) => this.raw(this.fix.t + t);
      if (to - from >= 1) speed = Math.max(0, (base(to) - base(from)) / (to - from));
      if (speed < MIN_SPEED) speed = 0;
    }
    return { m, pos: posAtMeters(this.net, this.train, m), speed };
  }
}
