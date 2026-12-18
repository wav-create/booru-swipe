import { DEFAULT_CREDITS_TAGS } from './timing.js';

export const APP_NAME = 'BooruSwipe';
export const APP_VERSION = '1.0';

// Used the first time the app runs, and by "Reset settings".
export const DEFAULT_SETTINGS = {
  source: 'e621',
  query: '',
  sort: 'random',
  ratings: { s: true, q: false, e: false },   // SAFE ONLY on first launch
  minScore: 0,          // hide posts scoring below this (0 = off)
  blacklist: '',
  creditsTags: DEFAULT_CREDITS_TAGS.join(' '),
  creditsRuleOn: true,
  loop: false,          // false = auto-advance to next video when one ends
  speed: 1,
  volume: 1,
  muted: false,
  dataSaver: false,
  discover: false,        // mix in videos similar to your favorites
  discoverPercent: 25,    // roughly what % of the feed is discovery
  username: '',
  apiKey: '',
  syncFavorites: false,
  proxyUrl: '',
  pageSize: 30,         // posts fetched per request (the site allows up to 320)

  // ----- Beat bar (OFF by default) -----
  beatOn: false,          // show the beat bar
  beatMinutes: 60,        // minutes to go from the start pace to the end pace
  beatPaceStart: 0.25,    // strokes (heart pairs) per second at the start
  beatPaceEnd: 5,         // strokes per second at the end
  beatK: 8,               // curve factor: 0 = straight line, higher = sharper S-curve
  beatStepSec: 10,        // only update the pace every this many seconds (0 = smooth)
  beatStepSize: 0.5,      // round the pace to steps of this size (0 = no rounding)
  beatTravel: 1.2,        // seconds a heart takes to reach the middle
  beatPos: 'top',         // 'top', 'mid' or 'bottom'
  beatSize: 34,           // heart size in pixels
  beatColor: '#9b27b0',   // heart color
  beatGlow: 35,           // faint white edge glow on each beat, in percent (0 = off)
  beatVibrate: false,     // vibrate when the hearts meet (Android)
  beatReadout: true,      // show elapsed time and current pace
  beatResetOnSearch: false,

  // ----- Random events (OFF by default; they only run while the beat bar is on) -----
  eventsOn: false,        // let random events change the pace now and then
  eventInterval: 30,      // pick an event every this many seconds
  eventChance: 100,       // chance (in percent) that an event really happens at each pick
  eventBanner: true,      // show the event's name and countdown on screen
  eventMessages: '',      // your own lines for the "Custom instruction" event, one per line
  events: {},             // each event's on/off and settings (filled in as you change them)

  // ----- Imported videos (your own files) -----
  importMode: 'off',      // 'off', 'mix' (in with the site's videos) or 'only' (just your imports)
  importMixPercent: 25,   // when mixed in: about this % of the feed is your imported videos
  importSkipRule: false,  // also start long imported videos part-way in (the 15% rule)
};

// Tags too common to say anything about your taste. Edit this list freely.
// Anything that shows up in nearly every video belongs here.
export const DISCOVER_IGNORE_TAGS = [
  'animated', 'video', 'sound', 'no_sound', 'sound_warning', 'loop', 'hi_res', 'absurd_res',
  'high_framerate', 'short_playtime', 'long_playtime', '3d_animation', '2d_animation',
  '3d_(artwork)', 'digital_media_(artwork)', 'conditional_dnp', 'unknown_artist',
  'solo', 'duo', 'group', 'male', 'female', 'anthro', 'feral', 'human', 'mammal',
  'clothed', 'clothing', 'ambiguous_gender',
];
