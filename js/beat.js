// Beat bar (optional): hearts travel in from both screen edges and meet in the middle
// of a bar with a flash. It is switched on in Settings, and every number below comes
// from Settings too (the defaults live in config.js).
const MIN_INTERVAL = 0.1;        // fastest allowed: seconds between hearts
const FLASH_MIN_INTERVAL = 0.34;  // faster than ~3 per second: no screen flash, only the ring pulses

export class Beat {
  constructor(getSettings) {
    this.get = getSettings;
    this.root = document.getElementById('beat');
    this.bar = this.root.querySelector('.beat-bar');
    this.target = this.root.querySelector('.beat-target');
    this.flash = this.root.querySelector('.beat-flash');
    this.reasons = new Set();   // why it is paused: 'user', 'hidden' or 'panel'
    this.anims = new Set();     // hearts currently flying
    this.clock = 0;             // ms since the ramp started (only counts while running)
    this.nextBeat = 0;          // clock time the next pair of hearts should ARRIVE
    this.curInterval = 10;
    this.last = 0;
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
    if (s.beatOn && !this.raf) {
      this.restart();
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.tick);
    } else if (!s.beatOn && this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.clearHearts();
    }
    this.syncPlayState();
  }

  // How many seconds between hearts, this many seconds into the ramp
  intervalAt(sec) {
    const s = this.get();
    const start = Math.max(MIN_INTERVAL, Number(s.beatStart) || 10);
    const end = Math.max(MIN_INTERVAL, Number(s.beatEnd) || 1);
    const rampSec = Math.max(1, (Number(s.beatRampMin) || 3) * 60);
    const u = Math.min(1, sec / rampSec);                       // 0 = start, 1 = fully ramped
    let shaped = u;                                             // "even"
    if (s.beatRamp === 'late') shaped = u * u;                  // gentle start, faster later
    else if (s.beatRamp === 'early') shaped = 1 - (1 - u) * (1 - u);   // fast start, gentle later
    return start + (end - start) * shaped;
  }

  restart() {
    this.clearHearts();
    this.clock = 0;
    this.curInterval = this.intervalAt(0);
    this.nextBeat = this.curInterval * 1000;
  }

  restartNow() {
    this.reasons.delete('user');
    this.restart();
    this.syncPlayState();
  }

  // Runs every frame. Releases hearts early enough that they ARRIVE on the beat.
  tick(now) {
    this.raf = requestAnimationFrame(this.tick);
    const dt = Math.min(100, now - this.last);   // ignore big gaps (e.g. the phone slept)
    this.last = now;
    if (this.reasons.size) return;               // paused
    this.clock += dt;
    const travel = Math.min(10, Math.max(0.3, Number(this.get().beatTravel) || 2)) * 1000;
    while (this.clock >= this.nextBeat - travel) {
      this.spawn(this.clock - (this.nextBeat - travel), travel);
      this.curInterval = this.intervalAt(this.nextBeat / 1000);
      this.nextBeat += this.curInterval * 1000;
    }
  }

  // One heart from each side, both heading for the middle
  spawn(offsetMs, travelMs) {
    const w = this.bar.clientWidth;
    const mid = w / 2;
    const make = (fromX, isLeft) => {
      const h = document.createElement('span');
      h.className = 'beat-heart';
      h.textContent = '♥';
      this.bar.appendChild(h);
      const a = h.animate([
        { transform: `translateX(${fromX}px)`, opacity: 0 },
        { transform: `translateX(${fromX + (mid - fromX) * 0.12}px)`, opacity: 1, offset: 0.12 },
        { transform: `translateX(${mid}px)`, opacity: 1 },
      ], { duration: travelMs, easing: 'linear', fill: 'forwards' });
      a.currentTime = offsetMs;     // if we are a little late, start part-way along
      this.anims.add(a);
      a.onfinish = () => {
        this.anims.delete(a);
        h.remove();
        if (isLeft) this.pulse();   // only one side triggers the flash
      };
    };
    make(0, true);
    make(w, false);
  }

  // The hearts met: ring pulse, optional flash, optional vibration
  pulse() {
    const s = this.get();
    this.target.animate([
      { transform: 'translate(-50%, -50%) scale(1.7)', boxShadow: '0 0 28px 8px #ff4d6d' },
      { transform: 'translate(-50%, -50%) scale(1)', boxShadow: '0 0 0 0 transparent' },
    ], { duration: 260, easing: 'ease-out' });
    const strength = (Number(s.beatFlash) || 0) / 100;
    if (strength > 0 && this.curInterval >= FLASH_MIN_INTERVAL) {
      this.flash.animate([{ opacity: strength }, { opacity: 0 }], { duration: 220, easing: 'ease-out' });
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
