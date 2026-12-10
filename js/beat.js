// Beat bar (optional): hearts travel in from both screen edges and meet in the middle
// of a bar. Each meeting is one "stroke". The pace follows an S-curve over time, and
// optional random events (see events.js) change it for a while.
// Turned on in Settings; every number comes from Settings (defaults live in config.js).
import { EventEngine } from './events.js';

const MIN_PACE = 0.05;          // strokes per second
const MAX_PACE = 8;             // safety cap for the curve itself
const MAX_RATE = 10;            // safety cap after events have changed the pace
const GLOW_CAP_PACE = 2.9;      // faster than this, the edge glow is capped at "Subtle"
const GLOW_CAP_STRENGTH = 0.35;

const HEART_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 ' +
  '2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 ' +
  '3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';

// ---------------------------------------------------------------- the pace curve
function clampPace(value, fallback) {
  return Math.min(MAX_PACE, Math.max(MIN_PACE, Number(value) || fallback));
}

// S-curve: 0 at the start, 1 at the end. k = how steep (0 = a straight line).
function shape(u, k) {
  if (k < 0.01) return u;
  const f = (x) => 1 / (1 + Math.exp(-k * (x - 0.5)));
  return (f(u) - f(0)) / (f(1) - f(0));
}

// Strokes per second, this many seconds into the session (before any events).
// With the two "step" settings at 0 the pace changes smoothly. Otherwise it moves in steps:
//   beatStepSec  = only re-check the curve every this many seconds, then hold the value
//   beatStepSize = round the pace to steps of this size (counted up from the start pace)
export function paceAt(sec, s) {
  const p0 = clampPace(s.beatPaceStart, 0.25);
  const p1 = clampPace(s.beatPaceEnd, 5);
  const total = Math.max(1, (Number(s.beatMinutes) || 60) * 60);
  const k = Math.max(0, Number(s.beatK) || 0);
  if (sec >= total) return p1;                    // the session is over: stay at the end pace

  const stepSec = Math.max(0, Number(s.beatStepSec) || 0);
  const t = stepSec > 0 ? Math.floor(sec / stepSec) * stepSec : sec;
  let p = p0 + (p1 - p0) * shape(Math.min(1, Math.max(0, t / total)), k);

  const stepSize = Math.max(0, Number(s.beatStepSize) || 0);
  if (stepSize > 0) {
    p = p0 + Math.round((p - p0) / stepSize) * stepSize;
    p = Math.min(Math.max(p0, p1), Math.max(Math.min(p0, p1), p));   // stay between start and end
  }
  return p;
}

function fmt(sec) {
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), r = sec % 60;
  const mm = String(m).padStart(2, '0'), ss = String(r).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// Draws the curve graph in Settings
export function drawCurve(canvas, s) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const padL = 48, padR = 14, padT = 14, padB = 28;
  const gw = W - padL - padR, gh = H - padT - padB;
  const total = Math.max(1, (Number(s.beatMinutes) || 60) * 60);
  const a = paceAt(0, s), b = paceAt(total, s);
  const lo = Math.min(a, b), hi = Math.max(a, b);

  ctx.fillStyle = '#1b1b22';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#3a3a48';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 10; i++) {
    const x = padL + (gw * i) / 10, y = padT + (gh * i) / 10;
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + gh); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + gw, y); ctx.stroke();
  }
  ctx.strokeStyle = s.beatColor || '#9b27b0';
  ctx.lineWidth = 3;
  ctx.beginPath();
  for (let i = 0; i <= 400; i++) {
    const u = i / 400;
    const x = padL + gw * u;
    const y = padT + gh * (1 - (paceAt(u * total, s) - lo) / (hi - lo || 1));
    if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
  }
  ctx.stroke();
  ctx.fillStyle = '#ddd';
  ctx.font = '13px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(hi.toFixed(2), padL - 6, padT + 5);
  ctx.fillText(lo.toFixed(2), padL - 6, padT + gh);
  ctx.textAlign = 'left';
  ctx.fillText('start', padL, H - 8);
  ctx.textAlign = 'right';
  ctx.fillText(`${Number(s.beatMinutes) || 60} min`, padL + gw, H - 8);
}

// ---------------------------------------------------------------- the beat bar
export class Beat {
  constructor(getSettings) {
    this.get = getSettings;
    this.root = document.getElementById('beat');
    this.bar = this.root.querySelector('.beat-bar');
    this.target = this.root.querySelector('.beat-target');
    this.glow = this.root.querySelector('.beat-glow');
    this.readout = this.root.querySelector('.beat-readout');
    this.eventEl = this.root.querySelector('.beat-event');
    this.eventTitle = this.root.querySelector('.beat-event-title');
    this.eventSub = this.root.querySelector('.beat-event-sub');
    this.target.innerHTML = HEART_SVG;
    this.engine = new EventEngine();   // random events (they only run if switched on in Settings)
    this.reasons = new Set();   // why it is paused: 'user', 'hidden' or 'panel'
    this.anims = new Set();     // hearts currently flying
    this.clock = 0;             // ms since the session started (only counts while running)
    this.nextBeat = 0;          // clock time the next pair of hearts should ARRIVE
    this.lastBeat = 0;          // clock time the latest pair of hearts arrives
    this.last = 0;
    this.lastReadout = 0;
    this.raf = 0;
    this.tick = this.tick.bind(this);
    document.addEventListener('visibilitychange', () => this.suspend('hidden', document.hidden));
  }

  // Call whenever a beat setting changes. Starts, stops or updates the bar.
  apply() {
    const s = this.get();
    this.root.hidden = !s.beatOn;
    this.root.dataset.pos = s.beatPos;
    this.root.style.setProperty('--beat-size', (Number(s.beatSize) || 34) + 'px');
    this.root.style.setProperty('--beat-color', s.beatColor || '#9b27b0');
    if (s.beatOn && !this.raf) {
      this.restart();
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.tick);
    } else if (!s.beatOn && this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.clearHearts();
    }
    this.updateReadout();
    this.updateBanner();
    this.syncPlayState();
  }

  restart() {
    this.clearHearts();
    this.engine.reset();
    this.clock = 0;
    this.lastBeat = 0;
    this.nextBeat = this.nextArrival(0);   // first stroke arrives after one interval
    this.updateReadout();
    this.updateBanner();
  }

  restartNow() {
    this.reasons.delete('user');
    this.restart();
    this.syncPlayState();
  }

  // Strokes per second at session time t (seconds), including any running event
  rateAt(t) {
    const s = this.get();
    let r = paceAt(t, s);
    if (s.eventsOn) r *= this.engine.multAt(t);
    return Math.min(MAX_RATE, r);
  }

  // If one stroke arrived at fromMs, when does the next one arrive?
  // We add up the pace in 50 ms steps until one whole stroke is complete. That way a
  // pause, or the start of a double-speed event, takes effect exactly on time.
  nextArrival(fromMs) {
    const s = this.get();
    const dt = 0.05;
    let t = fromMs / 1000;
    let acc = 0;
    for (let i = 0; i < 12000; i++) {            // gives up after 10 minutes of silence
      const mid = t + dt / 2;
      let rate = paceAt(mid, s);
      if (s.eventsOn) {
        this.engine.advanceTo(t + dt, s);        // decide which events happen up to here
        rate *= this.engine.multAt(mid);
      }
      rate = Math.min(MAX_RATE, rate);
      acc += rate * dt;
      t += dt;
      if (acc >= 1) return (t - (acc - 1) / rate) * 1000;
    }
    return t * 1000;
  }

  // Runs every frame. Releases hearts early enough that they ARRIVE on the beat.
  tick(now) {
    this.raf = requestAnimationFrame(this.tick);
    const dt = Math.min(100, now - this.last);   // ignore big gaps (e.g. the phone slept)
    this.last = now;
    if (this.reasons.size) return;               // paused
    this.clock += dt;
    const s = this.get();
    const travel = Math.min(10, Math.max(0.3, Number(s.beatTravel) || 1.2)) * 1000;
    while (this.clock >= this.nextBeat - travel) {
      this.spawn(this.clock - (this.nextBeat - travel), travel);
      this.lastBeat = this.nextBeat;
      this.nextBeat = this.nextArrival(this.nextBeat);
    }
    if (now - this.lastReadout > 250) {
      this.lastReadout = now;
      this.updateReadout();
      this.updateBanner();
    }
  }

  updateReadout() {
    const s = this.get();
    if (!s.beatReadout) { this.readout.textContent = ''; return; }
    const t = this.clock / 1000;
    this.readout.textContent = `${fmt(t)} · ${this.rateAt(t).toFixed(2)} strokes/s`;
  }

  // The event banner (name and countdown) and the green/red tint on the bar
  updateBanner() {
    const s = this.get();
    let st = null;
    if (s.eventsOn) {
      const t = this.clock / 1000;
      this.engine.advanceTo(t, s);
      st = this.engine.stateAt(t);
    }
    this.root.dataset.cue = st ? st.cue : '';
    const show = !!st && !!s.eventBanner;
    this.eventEl.hidden = !show;
    if (show) {
      this.eventTitle.textContent = st.title;
      this.eventSub.textContent = `${st.label} · ${Math.ceil(st.left)}s`;
      this.eventEl.dataset.cue = st.cue;
    }
  }

  // The "trigger now" button. Returns 'off', 'none' or 'ok'.
  triggerEvent() {
    const s = this.get();
    if (!s.beatOn || !s.eventsOn) return 'off';
    const ev = this.engine.triggerNow(this.clock / 1000, s);
    if (!ev) return 'none';
    this.nextBeat = this.nextArrival(Math.max(this.lastBeat, this.clock));   // re-plan the next stroke
    this.updateBanner();
    return 'ok';
  }

  // One heart from each side, both heading for the middle
  spawn(offsetMs, travelMs) {
    const w = this.bar.clientWidth;
    const mid = w / 2;
    const make = (fromX, isLeft) => {
      const h = document.createElement('span');
      h.className = 'beat-heart';
      h.innerHTML = HEART_SVG;
      this.bar.appendChild(h);
      const a = h.animate([
        { transform: `translateX(${fromX}px)`, opacity: 0 },
        { transform: `translateX(${fromX + (mid - fromX) * 0.1}px)`, opacity: 1, offset: 0.1 },
        { transform: `translateX(${mid}px)`, opacity: 1 },
      ], { duration: travelMs, easing: 'linear', fill: 'forwards' });
      a.currentTime = offsetMs;     // if we are a little late, start part-way along
      this.anims.add(a);
      a.onfinish = () => {
        this.anims.delete(a);
        h.remove();
        if (isLeft) this.pulse();   // only one side triggers the pulse
      };
    };
    make(0, true);
    make(w, false);
  }

  // The hearts met: middle heart pulses, faint edge glow, optional vibration
  pulse() {
    const s = this.get();
    const pace = Math.max(0.3, this.rateAt(this.clock / 1000));
    const color = s.beatColor || '#9b27b0';
    this.target.animate([
      { transform: 'translate(-50%, -50%) scale(1.4)', filter: `drop-shadow(0 0 12px ${color})` },
      { transform: 'translate(-50%, -50%) scale(1)', filter: 'drop-shadow(0 0 0 transparent)' },
    ], { duration: Math.min(240, 800 / pace), easing: 'ease-out' });

    let glow = (Number(s.beatGlow) || 0) / 100;
    if (pace > GLOW_CAP_PACE) glow = Math.min(glow, GLOW_CAP_STRENGTH);   // keep it gentle at high pace
    if (glow > 0) {
      this.glow.animate([{ opacity: glow }, { opacity: 0 }],
        { duration: Math.min(300, 850 / pace), easing: 'ease-out' });
    }
    if (s.beatVibrate && navigator.vibrate) navigator.vibrate(25);
  }

  // Pause or resume for a reason: 'user', 'hidden' or 'panel'
  suspend(reason, on) {
    if (on) this.reasons.add(reason); else this.reasons.delete(reason);
    this.syncPlayState();
  }
  toggleUser() {
    this.suspend('user', !this.reasons.has('user'));
    return this.reasons.has('user');   // true = now paused
  }
  syncPlayState() {
    const paused = this.reasons.size > 0;
    this.anims.forEach((a) => (paused ? a.pause() : a.play()));
    this.last = performance.now();
  }

  clearHearts() {
    this.anims.forEach((a) => a.cancel());
    this.anims.clear();
    this.bar.querySelectorAll('.beat-heart').forEach((h) => h.remove());
  }
}
