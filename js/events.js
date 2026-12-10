// Random events: every now and then the pace is changed for a while.
// This file only does the maths and never touches the screen.
// To add your own event, copy one of the entries in EVENT_DEFS below and change it.

const rnd = (a, b) => a + Math.random() * (b - a);
const between = (a, b) => (a <= b ? rnd(a, b) : rnd(b, a));
const num = (v, fallback) => {
  if (v === '' || v === null || v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// A setting that shows up in the event's gear menu in Settings
const P = (key, label, def, min, max, step) => ({ key, label, def, min, max, step });
const DUR = (min, max) => [
  P('durMin', 'Shortest length (seconds)', min, 1, 900, 1),
  P('durMax', 'Longest length (seconds)', max, 1, 900, 1),
];

// A "phase" is one stretch of an event. The speed multiplier slides from m0 to m1 across it
// (m = 1 is normal, 2 is double, 0 means the hearts stop).
// cue is 'green' or 'red' to tint the bar; label is what the banner says.
const ph = (from, to, m0, m1, label, cue = '') => ({ from, to, m0, m1, label, cue });
const length = (c) => Math.max(1, between(num(c.durMin, 10), num(c.durMax, 20)));
const speedLabel = (m) => `${Number(m.toFixed(2))}× speed`;

// One steady stretch at a fixed multiplier
const steady = (c, s, mult, label) => {
  const d = length(c);
  return { start: s, end: s + d, phases: [ph(s, s + d, mult, mult, label)] };
};

// Alternating stretches until the event's length is used up.
// step(i) says what stretch number i looks like: { len, m, label, cue }
const alternate = (s, d, step) => {
  const phases = [];
  let t = s;
  let i = 0;
  while (t < s + d - 0.01) {
    const { len, m, label, cue } = step(i++);
    const to = Math.min(s + d, t + Math.max(0.5, len));
    phases.push(ph(t, to, m, m, label, cue || ''));
    t = to;
  }
  return { start: s, end: s + d, phases };
};

export function messagesOf(settings) {
  return String(settings.eventMessages || '').split('\n').map((l) => l.trim()).filter(Boolean);
}

// ---------------------------------------------------------------- the events
// make(c, s, settings): c = this event's settings, s = start time in seconds.
// It returns { start, end, phases: [...] }.
export const EVENT_DEFS = [
  {
    id: 'double', name: 'Double Stroke Speed',
    about: 'The pace is multiplied for a while, then goes back to normal.',
    params: [...DUR(10, 20), P('mult', 'Speed multiplier', 2, 1, 5, 0.1)],
    make(c, s) { const m = Math.max(0.1, num(c.mult, 2)); return steady(c, s, m, speedLabel(m)); },
  },
  {
    id: 'half', name: 'Half Stroke Speed',
    about: 'The pace is multiplied by a number below 1 for a while.',
    params: [...DUR(10, 20), P('mult', 'Speed multiplier', 0.5, 0.1, 1, 0.05)],
    make(c, s) { const m = Math.max(0.1, num(c.mult, 0.5)); return steady(c, s, m, speedLabel(m)); },
  },
  {
    id: 'random', name: 'Random Strokes',
    about: 'The pace jumps to a new random multiplier every few seconds.',
    params: [
      ...DUR(15, 30),
      P('low', 'Lowest multiplier', 0.5, 0.1, 5, 0.1),
      P('high', 'Highest multiplier', 2, 0.1, 5, 0.1),
      P('every', 'Pick a new speed every (seconds)', 3, 0.5, 60, 0.5),
    ],
    make(c, s) {
      const d = length(c);
      const every = Math.max(0.5, num(c.every, 3));
      const lo = Math.max(0.1, num(c.low, 0.5));
      const hi = Math.max(lo, num(c.high, 2));
      const phases = [];
      for (let t = s; t < s + d - 0.01; t += every) {
        const m = between(lo, hi);
        phases.push(ph(t, Math.min(s + d, t + every), m, m, speedLabel(m)));
      }
      return { start: s, end: s + d, phases };
    },
  },
  {
    id: 'rising', name: 'Rising Stroke Pace',
    about: 'The pace climbs steadily from normal up to a multiplier, then drops back.',
    params: [...DUR(15, 30), P('peak', 'Multiplier at the end', 2, 1, 5, 0.1)],
    make(c, s) {
      const d = length(c);
      const peak = Math.max(1, num(c.peak, 2));
      return { start: s, end: s + d, phases: [ph(s, s + d, 1, peak, 'Pace rising')] };
    },
  },
  {
    id: 'pause', name: 'Pause',
    about: 'The hearts stop completely, then start again.',
    params: [...DUR(5, 15)],
    make(c, s) { return steady(c, s, 0, 'Pause'); },
  },
  {
    id: 'bursts', name: 'Bursts of Strokes',
    about: 'Short fast bursts, with a rest in between each one.',
    params: [
      P('countMin', 'Fewest bursts', 3, 1, 30, 1),
      P('countMax', 'Most bursts', 5, 1, 30, 1),
      P('burstSec', 'Length of each burst (seconds)', 3, 0.5, 60, 0.5),
      P('burstMult', 'Speed during a burst (multiplier)', 2, 0.1, 5, 0.1),
      P('restSec', 'Rest between bursts (seconds)', 3, 0.5, 60, 0.5),
    ],
    make(c, s) {
      const count = Math.max(1, Math.round(between(num(c.countMin, 3), num(c.countMax, 5))));
      const b = Math.max(0.5, num(c.burstSec, 3));
      const r = Math.max(0.5, num(c.restSec, 3));
      const m = Math.max(0.1, num(c.burstMult, 2));
      const phases = [];
      let t = s;
      for (let i = 0; i < count; i++) {
        phases.push(ph(t, t + b, m, m, `Burst ${i + 1} of ${count}`));
        t += b;
        if (i < count - 1) { phases.push(ph(t, t + r, 0, 0, 'Rest')); t += r; }
      }
      return { start: s, end: t, phases };
    },
  },
  {
    id: 'redgreen', name: 'Green Light/Red Light',
    about: 'Green means normal pace, red means the hearts stop. The bar turns green or red.',
    params: [
      ...DUR(20, 40),
      P('greenMin', 'Shortest green (seconds)', 4, 1, 120, 1),
      P('greenMax', 'Longest green (seconds)', 10, 1, 120, 1),
      P('redMin', 'Shortest red (seconds)', 3, 1, 120, 1),
      P('redMax', 'Longest red (seconds)', 8, 1, 120, 1),
    ],
    make(c, s) {
      return alternate(s, length(c), (i) => (i % 2 === 0
        ? { len: between(num(c.greenMin, 4), num(c.greenMax, 10)), m: 1, label: 'Green light', cue: 'green' }
        : { len: between(num(c.redMin, 3), num(c.redMax, 8)), m: 0, label: 'Red light', cue: 'red' }));
    },
  },
  {
    id: 'teasing', name: 'Teasing Strokes',
    about: 'Mostly slow, with quick flicks in between. (My guess at what this one does. Change the numbers to suit.)',
    params: [
      ...DUR(20, 40),
      P('slowMult', 'Slow speed (multiplier)', 0.3, 0.1, 2, 0.05),
      P('slowMin', 'Shortest slow stretch (seconds)', 3, 0.5, 60, 0.5),
      P('slowMax', 'Longest slow stretch (seconds)', 6, 0.5, 60, 0.5),
      P('flickMult', 'Quick speed (multiplier)', 1.5, 0.1, 5, 0.1),
      P('flickMin', 'Shortest quick stretch (seconds)', 1, 0.5, 60, 0.5),
      P('flickMax', 'Longest quick stretch (seconds)', 2, 0.5, 60, 0.5),
    ],
    make(c, s) {
      return alternate(s, length(c), (i) => (i % 2 === 0
        ? { len: between(num(c.slowMin, 3), num(c.slowMax, 6)), m: Math.max(0.1, num(c.slowMult, 0.3)), label: 'Slow' }
        : { len: between(num(c.flickMin, 1), num(c.flickMax, 2)), m: Math.max(0.1, num(c.flickMult, 1.5)), label: 'Quick' }));
    },
  },
  {
    id: 'custom', name: 'Custom instruction', needsMessages: true,
    about: 'Shows one of your own lines of text (write them in the box below). The pace does not change.',
    params: [P('showSec', 'Show each one for (seconds)', 8, 2, 120, 1)],
    make(c, s, settings) {
      const lines = messagesOf(settings);
      const d = Math.max(2, num(c.showSec, 8));
      const text = lines[Math.floor(Math.random() * lines.length)];
      return { start: s, end: s + d, phases: [ph(s, s + d, 1, 1, text)] };
    },
  },
];

// This event's settings: the defaults, plus whatever you changed in Settings
export function eventCfg(settings, def) {
  const cfg = { on: false };
  for (const p of def.params) cfg[p.key] = p.def;
  return Object.assign(cfg, (settings.events || {})[def.id] || {});
}

// ---------------------------------------------------------------- the engine
// Works in "session seconds" (the same clock the beat bar uses).
export class EventEngine {
  constructor() { this.reset(); }

  reset() {
    this.events = [];      // events that are scheduled, running, or just finished
    this.nextPick = null;  // session time of the next random pick
  }

  eligible(s) {
    return EVENT_DEFS.filter((def) => eventCfg(s, def).on && (!def.needsMessages || messagesOf(s).length));
  }

  // Decide which events happen up to time t. Safe to call again and again.
  advanceTo(t, s) {
    const interval = Math.max(5, num(s.eventInterval, 30));
    // first use, or events were switched off for a long while: start counting from now
    if (this.nextPick === null || t - this.nextPick > 2 * interval) this.nextPick = t + interval;
    while (this.nextPick <= t) {
      const start = this.nextPick;
      this.nextPick += interval;
      const last = this.events[this.events.length - 1];
      if (last && last.end > start) continue;                       // one is still running: skip this pick
      if (Math.random() * 100 >= num(s.eventChance, 100)) continue; // the "chance" setting said no
      const pool = this.eligible(s);
      if (!pool.length) continue;
      this.start(pool[Math.floor(Math.random() * pool.length)], start, s);
    }
    while (this.events.length > 4 && this.events[0].end < t - 120) this.events.shift();
  }

  start(def, at, s) {
    const ev = def.make(eventCfg(s, def), at, s);
    ev.id = def.id;
    ev.name = def.name;
    this.events.push(ev);
    return ev;
  }

  // Start a random event right now (the "trigger now" button). Returns null if none are ticked.
  triggerNow(t, s) {
    const pool = this.eligible(s);
    if (!pool.length) return null;
    for (const ev of this.events) if (ev.end > t) ev.end = t;       // cut off anything running or planned
    return this.start(pool[Math.floor(Math.random() * pool.length)], t, s);
  }

  // Speed multiplier at time t (1 = normal, 0 = hearts stopped)
  multAt(t) {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const ev = this.events[i];
      if (t >= ev.start && t < ev.end) {
        for (const p of ev.phases) {
          if (t >= p.from && t < p.to) return p.m0 + (p.m1 - p.m0) * ((t - p.from) / (p.to - p.from));
        }
        return 1;
      }
    }
    return 1;
  }

  // What to show on screen at time t, or null when nothing is happening
  stateAt(t) {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const ev = this.events[i];
      if (t >= ev.start && t < ev.end) {
        const p = ev.phases.find((x) => t >= x.from && t < x.to) || ev.phases[ev.phases.length - 1];
        return { id: ev.id, title: ev.name, label: p.label, cue: p.cue, left: ev.end - t };
      }
    }
    return null;
  }
}
