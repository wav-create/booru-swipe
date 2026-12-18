// Wires everything together: searching, loading more videos, buttons and panels.
import {
  settings, saveSettings, resetSettings, postKey,
  getFavorites, isFavorite, addFavorite, removeFavorite, toggleFavorite,
  getHistory, addHistory, clearHistory, getPresets, addPreset, deletePreset,
} from './storage.js';
import { SOURCES } from './sources/index.js';
import { Feed } from './feed.js';
import { $, esc, parseList, parseBlacklist, matchesBlacklist, formatTime } from './util.js';
import { DISCOVER_IGNORE_TAGS } from './config.js';
import { Beat, drawCurve } from './beat.js';
import { EVENT_DEFS, eventCfg } from './events.js';
import { initImports, importsAvailable, getLibrary, addFiles, removeItem, clearAll, getPost, storageInfo, requestPersist } from './imports.js';

const src = () => SOURCES[settings.source] || SOURCES.e621;

// ---------------------------------------------------------------- state
const state = {
  gen: 0,            // bumped on every new search so old replies get ignored
  mode: 'search',    // 'search' or 'static' (playing favorites/history)
  page: 1, seed: 0, seen: new Set(),
  loading: false, exhausted: false, blockedUntil: 0,
};
let histTimer = 0;
let toastTimer = 0;

// ---------------------------------------------------------------- the feed
const feed = new Feed($('feed'), {
  getSettings: () => settings,
  onCurrentChange,
  onNearEnd: () => loadMore(),
  onProgress,
  onDoubleTap,
  onUnlock: () => { $('sound-hint').hidden = true; },
});

// ---------------------------------------------------------------- beat bar (optional)
const beat = new Beat(() => settings);
function updateBeatUI() {
  $('btn-beat').hidden = !settings.beatOn;
  $('btn-beat').classList.toggle('paused', beat.reasons.has('user'));
}
function refreshBeatForm() {
  $('beat-k-val').textContent = Number(settings.beatK).toFixed(1);
  drawCurve($('beat-curve'), settings);
}

// The list of random events in Settings is built from the table in events.js
function buildEventsUI() {
  $('events-ui').innerHTML = EVENT_DEFS.map((def) => {
    const cfg = eventCfg(settings, def);
    const fields = def.params.map((p) =>
      `<label>${esc(p.label)}</label>` +
      `<input type="number" inputmode="decimal" data-ev="${def.id}" data-key="${p.key}" ` +
      `min="${p.min}" max="${p.max}" step="${p.step}" value="${cfg[p.key]}">`).join('');
    return `<div class="event-item">` +
      `<label class="check"><input type="checkbox" data-ev="${def.id}" data-key="on"${cfg.on ? ' checked' : ''}> ${esc(def.name)}</label>` +
      `<details class="event-details"><summary>⚙️ Settings for ${esc(def.name)}</summary>` +
      `<p class="muted">${esc(def.about)}</p>${fields}</details></div>`;
  }).join('');
}

function onCurrentChange(post) {
  if (post.local) {                                  // a video you imported yourself
    $('info-artist').textContent = post.title;
    $('info-meta').textContent = 'Imported';
    $('btn-open').hidden = true;                     // there is no web page to open
  } else {
    $('info-artist').textContent = post.artists && post.artists.length
      ? post.artists.slice(0, 2).join(', ') : 'unknown artist';
    const site = (SOURCES[post.source] || {}).name || post.source;
    $('info-meta').textContent = `▲ ${post.score ?? 0} · ${String(post.rating).toUpperCase()} · ${site}`
      + (post.discovered ? ` · ✨ ${post.discoveredVia}` : '');
    $('btn-open').hidden = false;
    $('btn-open').href = post.postUrl;
  }
  updateFavButton(post);
  clearTimeout(histTimer);                           // only count it if you stay 1.5s
  if (!post.local) histTimer = setTimeout(() => addHistory(post), 1500);
}

function onProgress(cur, dur) {
  if (!isFinite(dur) || dur <= 0) return;
  $('time-cur').textContent = formatTime(cur);
  $('time-dur').textContent = formatTime(dur);
  $('seek').value = Math.round((cur / dur) * 1000);
}

// ---------------------------------------------------------------- searching + loading
function startSearch() {
  state.gen++;
  state.mode = 'search';
  state.page = 1;
  state.seed = Math.floor(Math.random() * 1e9);
  state.seen.clear();
  state.exhausted = false;
  state.loading = false;
  state.blockedUntil = 0;
  if (settings.beatResetOnSearch) { beat.restartNow(); updateBeatUI(); }
  profile.counts.clear(); profile.n = 0;
  feed.clear();
  updateQueryLabel();
  showStatus('Loading videos…', { spinner: true });
  loadMore();
}

// ---------------------------------------------------------------- discovery ("more like my favorites")
const profile = { counts: new Map(), n: 0 };   // how often each tag shows up in your favorites
const IGNORE = new Set(DISCOVER_IGNORE_TAGS);

function favUserFromQuery() {
  const m = /(?:^|\s)fav:(\S+)/i.exec(settings.query || '');
  return m ? m[1] : null;
}

function learnFrom(posts) {
  for (const p of posts) {
    profile.n++;
    const counted = new Set();
    for (const group of Object.values(p.tagGroups || {})) {
      for (const t of group) {
        if (IGNORE.has(t) || /^\d{4}$/.test(t) || counted.has(t)) continue;   // skip years like 2025
        counted.add(t);
        profile.counts.set(t, (profile.counts.get(t) || 0) + 1);
      }
    }
  }
}

// Picks tags at random; tags that appear more in your favorites are picked more often.
function pickTaste(howMany) {
  const minCount = Math.max(2, Math.floor(profile.n * 0.08));   // must appear in ~8% of favorites
  const pool = [...profile.counts].filter(([, c]) => c >= minCount);
  const picked = [];
  while (picked.length < howMany && pool.length) {
    const total = pool.reduce((s, [, c]) => s + c, 0);
    let r = Math.random() * total;
    let idx = 0;
    for (; idx < pool.length - 1; idx++) { r -= pool[idx][1]; if (r <= 0) break; }
    picked.push(pool[idx][0]);
    pool.splice(idx, 1);
  }
  return picked;
}

function acceptable(p, blacklist) {
  return !state.seen.has(postKey(p)) && !matchesBlacklist(p, blacklist)
    && (p.score ?? 0) >= (settings.minScore || 0);
}

async function fetchDiscovery(want, user, blacklist, gen) {
  const out = [];
  for (let attempt = 0; attempt < 2 && out.length < want; attempt++) {
    const tags = pickTaste(2);          // 1 = broader results, 3 = narrower
    if (tags.length < 2) break;         // not enough favorites loaded to learn from yet
    try {
      const posts = await src().fetchDiscover({
        tags, excludeUser: user, limit: Math.min(40, want * 3 + 5), settings,
        search: { blacklist: settings.blacklist, ratings: settings.ratings, minScore: settings.minScore },
      });
      if (gen !== state.gen) return [];
      for (const p of posts) {
        if (out.length >= want) break;
        if (!acceptable(p, blacklist)) continue;
        p.discovered = true;
        p.discoveredVia = tags.join(' + ');
        state.seen.add(postKey(p));
        out.push(p);
      }
    } catch (e) { console.warn('Discovery failed:', e); break; }   // never break the normal feed
  }
  return out;
}

// Slots discovery videos in between your favorites
async function addDiscovery(favs, blacklist, gen) {
  const user = favUserFromQuery();
  if (!settings.discover || !user || !src().fetchDiscover || !favs.length) return favs;
  learnFrom(favs);
  const pct = Math.min(60, Math.max(5, settings.discoverPercent || 25));
  const want = Math.max(1, Math.round((favs.length * pct) / (100 - pct)));
  const found = await fetchDiscovery(want, user, blacklist, gen);
  const every = Math.max(1, Math.round((100 - pct) / pct));   // one discovery after every N favorites
  const out = [];
  let d = 0;
  favs.forEach((p, i) => {
    out.push(p);
    if (d < found.length && (i + 1) % every === 0) out.push(found[d++]);
  });
  return out.concat(found.slice(d));
}

async function loadMore() {
  if (state.mode !== 'search' || state.loading || state.exhausted) return;
  if (settings.importMode === 'only') return loadMoreImports();   // just your own videos: no website needed
  if (Date.now() < state.blockedUntil) return;
  state.loading = true;
  const gen = state.gen;
  try {
    const blacklist = parseBlacklist(settings.blacklist);
    let added = 0;
    for (let tries = 0; added === 0 && !state.exhausted && tries < 4; tries++) {
      const res = await src().fetchPage({
        search: { tags: settings.query, blacklist: settings.blacklist, ratings: settings.ratings,
                  sort: settings.sort, seed: state.seed, minScore: settings.minScore },
        page: state.page,
        settings,
      });
      if (gen !== state.gen) return;                 // a newer search started
      state.page++;
      if (!res.hasMore) state.exhausted = true;
      const fresh = res.posts.filter((p) => acceptable(p, blacklist));
      fresh.forEach((p) => state.seen.add(postKey(p)));  // never show the same video twice
      if (fresh.length) {
        const found = await addDiscovery(fresh, blacklist, gen);
        const mixed = await mixImports(found);             // your imported videos, if you chose "mix in"
        if (gen !== state.gen) return;
        feed.add(mixed);
        added += mixed.length;
        hideStatus();
      }
    }
    if (gen === state.gen && feed.count() === 0) {
      showStatus('No videos found. Try different tags, or allow more content ratings.', { edit: true });
    }
  } catch (err) {
    handleError(err, gen);
  } finally {
    if (gen === state.gen) state.loading = false;
  }
}

function handleError(err, gen) {
  if (gen !== state.gen) return;
  if (err.kind === 'end') {
    state.exhausted = true;
    if (feed.count() === 0) showStatus('No videos found for this search.', { edit: true });
    else toast('That is all the results for this search.');
    return;
  }
  state.blockedUntil = Date.now() + (err.kind === 'rate' ? 15000 : 8000);   // back off
  const msg = friendlyError(err);
  if (feed.count() === 0) showStatus(msg, { retry: true, edit: true });
  else toast(msg);
}

function friendlyError(err) {
  switch (err.kind) {
    case 'rate': return 'The site says we are going too fast (rate limited). Wait a few seconds, then try again.';
    case 'network': return 'Could not reach the site. Check your internet. If other sites work, the browser may be blocking the request. See the troubleshooting list.';
    case 'auth': return 'The site refused the request (401/403). If you entered a username and API key in Settings, check them. Otherwise the site may be blocking requests it cannot identify.';
    case 'toomany': return err.message;
    case 'http': return `The site returned an error (${err.status}). Try again in a bit.`;
    default: return 'Something went wrong: ' + (err.message || err);
  }
}

// Play a saved list (favorites / history) in the same swipe feed
async function playList(label, posts, index) {
  const list = [];
  let start = 0;
  for (let i = 0; i < posts.length; i++) {
    let p = posts[i];
    if (p.local) {                                   // an imported video: its old address stopped working, get a new one
      p = await getPost(p.id);
      if (!p) {
        if (i === index) { toast('That imported video is no longer on this device'); return; }
        continue;
      }
    }
    if (i === index) start = list.length;
    list.push(p);
  }
  if (!list.length) { toast('Nothing to play'); return; }
  state.gen++;
  state.mode = 'static';
  state.loading = false;
  feed.clear();
  hideStatus();
  $('query-label').textContent = label;
  feed.add(list);
  feed.scrollToIndex(start);
}

function updateQueryLabel() {
  const sort = (src().sorts.find((s) => s.id === settings.sort) || {}).label || '';
  const min = settings.minScore > 0 ? ` · ${settings.minScore}+` : '';
  let label = settings.importMode === 'only' ? 'Imported videos' : (settings.query || 'all videos') + ' · ' + sort + min;
  if (settings.importMode === 'mix') label += ' + imports';
  $('query-label').textContent = label;
}

// ---------------------------------------------------------------- status + toast
let statusEditPanel = 'panel-search';
function showStatus(text, { spinner = false, retry = false, edit = false, editLabel = 'Edit search', editPanel = 'panel-search' } = {}) {
  $('status').hidden = false;
  document.body.classList.add('empty');
  $('status-text').textContent = text;
  $('status-spinner').hidden = !spinner;
  $('status-retry').hidden = !retry;
  $('status-edit').hidden = !edit;
  $('status-edit').textContent = editLabel;
  statusEditPanel = editPanel;
}
function hideStatus() { $('status').hidden = true; document.body.classList.remove('empty'); }
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}
$('status-retry').addEventListener('click', () => {
  state.blockedUntil = 0;
  if (feed.count() === 0) startSearch(); else loadMore();
});
$('status-edit').addEventListener('click', () => openPanel(statusEditPanel));

// ---------------------------------------------------------------- favorites
function updateFavButton(post) {
  const on = isFavorite(post);
  $('btn-fav').textContent = on ? '♥' : '♡';
  $('btn-fav').classList.toggle('on', on);
}
function syncFavorite(post) {
  if (!settings.syncFavorites || post.local) return;   // imported videos don't exist on the site
  const s = SOURCES[post.source];
  if (s && s.favorite) s.favorite(post, settings).catch(() => toast('Saved here, but could not save to your site account.'));
}
function onDoubleTap(post) {                // double-tap only ever ADDS
  if (addFavorite(post)) syncFavorite(post);
  updateFavButton(post);
}
$('btn-fav').addEventListener('click', () => {
  const p = feed.getCurrent();
  if (!p) return;
  if (toggleFavorite(p)) syncFavorite(p);
  updateFavButton(p);
});

// ---------------------------------------------------------------- audio / speed / loop / seek buttons
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
function updateAudioUI() {
  $('btn-mute').textContent = (settings.muted || settings.volume === 0) ? '🔇' : '🔊';
  $('volume').value = settings.volume;
  $('btn-speed').textContent = settings.speed + '×';
  $('btn-loop').textContent = settings.loop ? '🔁 Loop' : '⏭ Next';
}
$('btn-mute').addEventListener('click', () => {
  if (settings.volume === 0) settings.volume = 1;
  settings.muted = !settings.muted;
  saveSettings(); feed.applyAudioCurrent(); updateAudioUI();
});
$('volume').addEventListener('input', () => {
  settings.volume = Number($('volume').value);
  settings.muted = false;
  saveSettings(); feed.applyAudioCurrent(); updateAudioUI();
});
$('btn-speed').addEventListener('click', () => {
  settings.speed = SPEEDS[(SPEEDS.indexOf(settings.speed) + 1) % SPEEDS.length];
  saveSettings(); feed.applySpeedCurrent(); updateAudioUI(); syncSettingsForm();
});
$('btn-loop').addEventListener('click', () => {
  settings.loop = !settings.loop;
  saveSettings(); updateAudioUI(); syncSettingsForm();
  toast(settings.loop ? 'Videos will loop' : 'Videos will move to the next one');
});

// ----- Fullscreen + hide controls -----
function inFullscreen() { return !!document.fullscreenElement; }
function toggleFullscreen(want) {
  if (want === undefined) want = !inFullscreen();
  if (want && !inFullscreen()) {
    const el = document.documentElement;
    if (el.requestFullscreen) {
      el.requestFullscreen({ navigationUI: 'hide' }).catch(() => toast('This browser would not go fullscreen'));
    } else {
      toast('Fullscreen is not supported in this browser');
    }
  } else if (!want && inFullscreen()) {
    document.exitFullscreen().catch(() => {});
  }
}
// Keeps the ⛶ button's color in sync, even if you leave fullscreen with the Back gesture
document.addEventListener('fullscreenchange', () => {
  $('btn-full').classList.toggle('on', inFullscreen());
});
$('btn-full').addEventListener('click', () => toggleFullscreen());
$('btn-hideui').addEventListener('click', () => {
  const hide = !document.body.classList.contains('ui-hidden');
  document.body.classList.toggle('ui-hidden', hide);
  toggleFullscreen(hide);   // delete this line if you want 👁 to hide the controls only
});

const seek = $('seek');
seek.addEventListener('pointerdown', () => feed.setScrubbing(true));
['pointerup', 'pointercancel', 'change'].forEach((ev) => seek.addEventListener(ev, () => feed.setScrubbing(false)));
seek.addEventListener('input', () => {
  feed.seekFraction(seek.value / 1000);
  const v = feed.currentVideo();
  if (v) $('time-cur').textContent = formatTime(v.currentTime);
});

// ---------------------------------------------------------------- panels
const PANELS = ['panel-search', 'panel-settings', 'panel-favs', 'panel-history', 'panel-tags', 'panel-imports'];
let openId = null;
const RENDER = {
  'panel-search': () => { fillSearchForm(); renderPresets(); },
  'panel-settings': refreshBeatForm,
  'panel-favs': renderFavs,
  'panel-history': renderHistory,
  'panel-tags': renderTags,
  'panel-imports': renderImports,
};
function openPanel(id) {
  beat.suspend('panel', true);                         // the beat bar pauses while a panel is open
  PANELS.forEach((p) => { $(p).hidden = p !== id; });
  $(id).scrollTop = 0;
  if (!openId) history.pushState({ panel: id }, '');   // so the phone's Back button closes the panel
  openId = id;
  if (RENDER[id]) RENDER[id]();
}
function closePanel() { if (openId) history.back(); }
window.addEventListener('popstate', () => {
  PANELS.forEach((p) => { $(p).hidden = true; });
  openId = null;
  beat.suspend('panel', false);
});
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closePanel));
$('btn-search').addEventListener('click', () => openPanel('panel-search'));
$('btn-favs').addEventListener('click', () => openPanel('panel-favs'));
$('btn-history').addEventListener('click', () => openPanel('panel-history'));
$('btn-settings').addEventListener('click', () => openPanel('panel-settings'));
$('btn-tags').addEventListener('click', () => { if (feed.getCurrent()) openPanel('panel-tags'); });

// ---------------------------------------------------------------- search panel
function fillSearchForm() {
  $('search-input').value = settings.query;
  const sel = $('search-sort');
  sel.innerHTML = src().sorts.map((s) => `<option value="${s.id}">${esc(s.label)}</option>`).join('');
  sel.value = settings.sort;
  $('rate-s').checked = settings.ratings.s;
  $('rate-q').checked = settings.ratings.q;
  $('rate-e').checked = settings.ratings.e;
  $('search-minscore').value = settings.minScore > 0 ? settings.minScore : '';
  $('search-import').value = settings.importMode;
}
function readSearchForm() {
  settings.query = $('search-input').value.trim();
  settings.sort = $('search-sort').value;
  settings.ratings = { s: $('rate-s').checked, q: $('rate-q').checked, e: $('rate-e').checked };
  if (!settings.ratings.s && !settings.ratings.q && !settings.ratings.e) settings.ratings.s = true;
  settings.minScore = Math.max(0, parseInt($('search-minscore').value, 10) || 0);
  settings.importMode = $('search-import').value;
  saveSettings();
}
$('rate-e').addEventListener('change', (e) => {
  if (e.target.checked && !settings.ratings.e &&
      !confirm('Explicit content can include adult material. Turn it on?')) e.target.checked = false;
});
function runSearchFromForm() { readSearchForm(); closePanel(); startSearch(); }
$('search-go').addEventListener('click', runSearchFromForm);
$('search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearchFromForm(); });

function searchForTag(tag) { settings.query = tag; saveSettings(); closePanel(); startSearch(); }

// Saved searches
function renderPresets() {
  const ps = getPresets();
  $('preset-list').innerHTML = ps.length
    ? ps.map((p, i) => `<span class="chip"><button data-apply="${i}">${esc(p.name)}</button>` +
        `<button class="x" data-del="${i}" aria-label="Delete">✕</button></span>`).join('')
    : '<span class="muted">None yet. Fill in a search above and press "Save as preset".</span>';
}
$('preset-save').addEventListener('click', () => {
  readSearchForm();
  const name = (prompt('Name for this saved search:', settings.query || 'My search') || '').trim();
  if (!name) return;
  addPreset({ name, query: settings.query, sort: settings.sort, ratings: { ...settings.ratings }, minScore: settings.minScore });
  renderPresets();
});
$('preset-list').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const ps = getPresets();
  if (b.dataset.del !== undefined) { deletePreset(ps[Number(b.dataset.del)].name); renderPresets(); }
  else if (b.dataset.apply !== undefined) {
    const p = ps[Number(b.dataset.apply)];
    settings.query = p.query; settings.sort = p.sort; settings.ratings = { ...p.ratings };
    settings.minScore = p.minScore || 0;
    saveSettings(); closePanel(); startSearch();
  }
});

// ---------------------------------------------------------------- settings panel
const boundWriters = [];
function bind(id, key, kind = 'text') {
  const el = $(id);
  const writeToForm = () => { if (kind === 'checkbox') el.checked = !!settings[key]; else el.value = settings[key]; };
  el.addEventListener('input', () => {
    settings[key] = kind === 'checkbox' ? el.checked : kind === 'number' ? Number(el.value) : el.value;
    saveSettings();
  });
  boundWriters.push(writeToForm);
  writeToForm();
}
function syncSettingsForm() { boundWriters.forEach((f) => f()); }

$('set-source').innerHTML = Object.values(SOURCES).map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
bind('set-source', 'source');
bind('set-loop', 'loop', 'checkbox');
bind('set-speed', 'speed', 'number');
bind('set-datasaver', 'dataSaver', 'checkbox');
bind('set-discover', 'discover', 'checkbox');
bind('set-discover-pct', 'discoverPercent', 'number');
bind('set-credits-on', 'creditsRuleOn', 'checkbox');
bind('set-credits', 'creditsTags');
bind('set-blacklist', 'blacklist');
bind('set-user', 'username');
bind('set-key', 'apiKey');
bind('set-sync', 'syncFavorites', 'checkbox');
bind('set-proxy', 'proxyUrl');
bind('set-import-pct', 'importMixPercent', 'number');
bind('set-import-skip', 'importSkipRule', 'checkbox');

// Beat bar settings
bind('set-beat-on', 'beatOn', 'checkbox');
bind('set-beat-minutes', 'beatMinutes', 'number');
bind('set-beat-pace-start', 'beatPaceStart', 'number');
bind('set-beat-pace-end', 'beatPaceEnd', 'number');
bind('set-beat-k', 'beatK', 'number');
bind('set-beat-step-sec', 'beatStepSec', 'number');
bind('set-beat-step-size', 'beatStepSize', 'number');
bind('set-beat-travel', 'beatTravel', 'number');
bind('set-beat-pos', 'beatPos');
bind('set-beat-size', 'beatSize', 'number');
bind('set-beat-color', 'beatColor');
bind('set-beat-glow', 'beatGlow', 'number');
bind('set-beat-vibrate', 'beatVibrate', 'checkbox');
bind('set-beat-readout', 'beatReadout', 'checkbox');
bind('set-beat-reset', 'beatResetOnSearch', 'checkbox');

// Random events settings
bind('set-events-on', 'eventsOn', 'checkbox');
bind('set-event-interval', 'eventInterval', 'number');
bind('set-event-chance', 'eventChance', 'number');
bind('set-event-banner', 'eventBanner', 'checkbox');
bind('set-event-messages', 'eventMessages');

['set-beat-on', 'set-beat-minutes', 'set-beat-pace-start', 'set-beat-pace-end', 'set-beat-k',
 'set-beat-step-sec', 'set-beat-step-size', 'set-beat-travel', 'set-beat-pos', 'set-beat-size',
 'set-beat-color', 'set-beat-glow', 'set-beat-vibrate', 'set-beat-readout',
 'set-events-on', 'set-event-banner']
  .forEach((id) => $(id).addEventListener('input', () => { beat.apply(); updateBeatUI(); refreshBeatForm(); }));

// Each event's own on/off box and numbers (they are created by buildEventsUI)
$('events-ui').addEventListener('input', (e) => {
  const el = e.target;
  const id = el.dataset.ev;
  const key = el.dataset.key;
  if (!id || !key) return;
  settings.events = settings.events || {};
  settings.events[id] = settings.events[id] || {};
  settings.events[id][key] = key === 'on' ? el.checked : Number(el.value);
  saveSettings();
});
$('btn-event-now').addEventListener('click', () => {
  const r = beat.triggerEvent();
  if (r === 'off') toast('Turn on the beat bar and random events first');
  else if (r === 'none') toast('Tick at least one event first');
  else toast('Event started. Close Settings to watch it.');
});

$('btn-beat').addEventListener('click', () => {
  const paused = beat.toggleUser();
  updateBeatUI();
  toast(paused ? 'Beat paused' : 'Beat running');
});
$('btn-beat-restart').addEventListener('click', () => {
  beat.restartNow(); updateBeatUI(); toast('Session restarted');
});

$('set-loop').addEventListener('input', updateAudioUI);
$('set-speed').addEventListener('input', () => { feed.applySpeedCurrent(); updateAudioUI(); });
$('set-source').addEventListener('input', () => {
  settings.sort = src().sorts[0].id; saveSettings(); toast('Source changed. Run a new search.');
});

$('btn-clear-history').addEventListener('click', () => {
  if (confirm('Clear your watch history?')) { clearHistory(); toast('History cleared'); }
});
$('btn-reset').addEventListener('click', () => {
  if (!confirm('Reset all settings to the defaults? (Favorites and saved searches are kept.)')) return;
  resetSettings(); syncSettingsForm(); updateAudioUI();
  buildEventsUI();
  beat.apply(); updateBeatUI(); refreshBeatForm();
  toast('Settings reset');
});

// Credits tag finder: asks the site what tags really exist
$('tagfind-go').addEventListener('click', async () => {
  const q = $('tagfind-q').value.trim();
  if (!q) return;
  const box = $('tagfind-results');
  box.textContent = 'Searching…';
  try {
    const tags = await src().searchTags(q, settings);
    box.innerHTML = tags.length
      ? tags.map((t) => `<span class="chip"><button data-tag="${esc(t.name)}">${esc(t.name)} <small>(${t.count})</small></button></span>`).join('')
      : 'No matching tags.';
  } catch (err) { box.textContent = friendlyError(err); }
});
$('tagfind-results').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tag]');
  if (!b) return;
  const ta = $('set-credits');
  if (!parseList(ta.value).includes(b.dataset.tag)) {
    ta.value = (ta.value.trim() + ' ' + b.dataset.tag).trim();
    ta.dispatchEvent(new Event('input'));
    toast('Added ' + b.dataset.tag);
  }
});

// ---------------------------------------------------------------- favorites / history / tags panels
function renderFavs() {
  const favs = getFavorites();
  $('fav-label').textContent = favs.length ? `${favs.length} saved. Tap one to watch it.` : '';
  $('fav-grid').innerHTML = favs.length
    ? favs.map((p, i) => `<div class="grid-item"><button class="thumb" data-i="${i}">` +
        `<img src="${esc(p.posterUrl)}" alt="" loading="lazy"></button>` +
        (p.local ? '<span class="badge">📁</span>' : '') +
        `<button class="rm" data-rm="${i}" aria-label="Remove">✕</button></div>`).join('')
    : '<p class="muted">Nothing here yet. Double-tap a video or press ♥ to save it.</p>';
}
$('fav-grid').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const favs = getFavorites();
  if (b.dataset.rm !== undefined) { removeFavorite(favs[Number(b.dataset.rm)]); renderFavs(); const c = feed.getCurrent(); if (c) updateFavButton(c); }
  else if (b.dataset.i !== undefined) { const list = [...favs]; closePanel(); playList('Favorites', list, Number(b.dataset.i)); }
});

function renderHistory() {
  const h = getHistory();
  $('history-list').innerHTML = h.length
    ? h.map((p, i) => `<button class="list-item" data-i="${i}"><img src="${esc(p.posterUrl)}" alt="" loading="lazy">` +
        `<span>${esc((p.artists && p.artists[0]) || 'unknown artist')}<br><small class="muted">▲ ${p.score ?? 0} · #${p.id}</small></span></button>`).join('')
    : '<p class="muted">Nothing watched yet.</p>';
}
$('history-list').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-i]');
  if (b) { const list = [...getHistory()]; closePanel(); playList('History', list, Number(b.dataset.i)); }
});

const TAG_GROUPS = { artist: 'Artist', copyright: 'Copyright', character: 'Character',
                     species: 'Species', general: 'General', lore: 'Lore', meta: 'Meta' };
function renderTags() {
  const p = feed.getCurrent();
  const box = $('tags-body');
  if (!p) { box.textContent = 'No video selected.'; return; }
  if (p.local) { box.textContent = 'Imported videos have no tags.'; return; }
  box.innerHTML = Object.entries(TAG_GROUPS).map(([k, label]) => {
    const tags = (p.tagGroups || {})[k] || [];
    if (!tags.length) return '';
    return `<h3>${label}</h3><div class="chips">` +
      tags.map((t) => `<span class="chip"><button data-tag="${esc(t)}">${esc(t)}</button></span>`).join('') + '</div>';
  }).join('');
}
$('tags-body').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tag]');
  if (b) searchForTag(b.dataset.tag);
});

// ---------------------------------------------------------------- imported videos
let importBag = [];            // imported videos not shown yet in this round
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const fmtSize = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB'
  : b >= 1048576 ? Math.round(b / 1048576) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

// Takes up to n DIFFERENT imported videos, in random order. When all have been used, it reshuffles.
async function takeImports(n) {
  const lib = getLibrary();
  n = Math.min(n, lib.length);
  const out = [];
  for (let guard = 0; out.length < n && guard < n * 4 + 8; guard++) {
    if (!importBag.length) importBag = shuffle(lib.map((m) => m.id));
    const id = importBag.pop();
    if (out.some((p) => p.id === id)) continue;
    const post = await getPost(id);
    if (post) out.push(post);
  }
  return out;
}

// "Mix in" mode: spreads imported videos evenly between the site's videos
async function mixImports(posts) {
  if (settings.importMode !== 'mix' || !getLibrary().length) return posts;
  const pct = Math.min(90, Math.max(5, Number(settings.importMixPercent) || 25));
  const want = Math.max(1, Math.round((posts.length * pct) / (100 - pct)));
  const imports = await takeImports(want);
  if (!imports.length) return posts;
  const every = Math.max(1, Math.round(posts.length / imports.length));
  const out = [];
  let k = 0;
  posts.forEach((p, i) => {
    out.push(p);
    if (k < imports.length && (i + 1) % every === 0) out.push(imports[k++]);
  });
  return out.concat(imports.slice(k));
}

// "Only imported" mode: endless, reshuffled each time you have seen them all
async function loadMoreImports() {
  if (state.loading) return;
  const lib = getLibrary();
  if (!lib.length) {
    showStatus('You have not imported any videos yet. Add some, then search again.',
      { edit: true, editLabel: 'Add videos', editPanel: 'panel-imports' });
    return;
  }
  state.loading = true;
  const gen = state.gen;
  try {
    const posts = await takeImports(Math.min(lib.length, 10));
    if (gen !== state.gen) return;
    if (posts.length) { feed.add(posts); hideStatus(); }
    else if (feed.count() === 0) showStatus('Could not open your imported videos.', { retry: true });
  } finally {
    if (gen === state.gen) state.loading = false;
  }
}

// The "Imported videos" panel
async function renderImports() {
  const lib = getLibrary();
  $('import-list').innerHTML = lib.length
    ? lib.map((m) => `<div class="import-item"><img src="${esc(m.thumb)}" alt="">` +
        `<div class="import-meta"><div class="import-name">${esc(m.name)}</div>` +
        `<div class="muted">${fmtSize(m.size)} · ${m.duration ? formatTime(m.duration) : 'length unknown'}</div></div>` +
        `<button class="btn" data-del="${esc(m.id)}">Remove</button></div>`).join('')
    : '<p class="muted">Nothing imported yet.</p>';
  $('btn-import-clear').hidden = !lib.length;
  if (!importsAvailable()) {
    $('import-status').textContent = 'Storing videos is not available in this browser mode (private windows often block it).';
  }
  const info = await storageInfo();
  $('import-storage').textContent = info
    ? `This site is using ${fmtSize(info.usage)} of about ${fmtSize(info.quota)} available on this device.` : '';
}

async function importFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  requestPersist();                                  // asks the browser to keep the files safe
  const res = await addFiles(files, (i, n, name) => {
    $('import-status').textContent = `Importing ${i} of ${n}: ${name}`;
  });
  $('import-status').textContent = res.failed.length
    ? 'Could not import: ' + res.failed.map((f) => `${f.name} (${f.reason})`).join('; ') : '';
  toast(res.added ? `Imported ${res.added} video${res.added > 1 ? 's' : ''}` : 'Nothing was imported');
  if (openId === 'panel-imports') renderImports();
}

$('btn-open-imports').addEventListener('click', () => openPanel('panel-imports'));
$('btn-import-pick').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';                               // lets you pick the same file again later
  await importFiles(files);
});
$('import-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-del]');
  if (!b) return;
  await removeItem(b.dataset.del);
  removeFavorite({ source: 'local', id: b.dataset.del });
  importBag = importBag.filter((id) => id !== b.dataset.del);
  const cur = feed.getCurrent();
  if (cur) updateFavButton(cur);
  renderImports();
});
$('btn-import-clear').addEventListener('click', async () => {
  if (!confirm('Remove all imported videos from this device?')) return;
  await clearAll();
  getFavorites().filter((f) => f.source === 'local').forEach((f) => removeFavorite(f));
  importBag = [];
  const cur = feed.getCurrent();
  if (cur) updateFavButton(cur);
  renderImports();
});

// Drag and drop (computer): drop video files anywhere on the page
const dragHasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
window.addEventListener('dragover', (e) => { if (dragHasFiles(e)) { e.preventDefault(); $('import-drop').classList.add('over'); } });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('import-drop').classList.remove('over'); });
window.addEventListener('drop', (e) => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  $('import-drop').classList.remove('over');
  importFiles(e.dataTransfer.files);
});

// ---------------------------------------------------------------- go!
updateAudioUI();
$('sound-hint').hidden = settings.muted;
buildEventsUI();
beat.apply();
updateBeatUI();
refreshBeatForm();
// Load the list of imported videos first (it is quick), but never wait more than 3 seconds for it
Promise.race([initImports(), new Promise((r) => setTimeout(r, 3000))]).then(() => startSearch());

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Service worker failed:', err));
}// Wires everything together: searching, loading more videos, buttons and panels.
import {
  settings, saveSettings, resetSettings, postKey,
  getFavorites, isFavorite, addFavorite, removeFavorite, toggleFavorite,
  getHistory, addHistory, clearHistory, getPresets, addPreset, deletePreset,
} from './storage.js';
import { SOURCES } from './sources/index.js';
import { Feed } from './feed.js';
import { $, esc, parseList, parseBlacklist, matchesBlacklist, formatTime } from './util.js';
import { DISCOVER_IGNORE_TAGS } from './config.js';
import { Beat, drawCurve } from './beat.js';
import { EVENT_DEFS, eventCfg } from './events.js';
import { initImports, importsAvailable, getLibrary, addFiles, removeItem, clearAll, getPost, storageInfo, requestPersist } from './imports.js';

const src = () => SOURCES[settings.source] || SOURCES.e621;

// ---------------------------------------------------------------- state
const state = {
  gen: 0,            // bumped on every new search so old replies get ignored
  mode: 'search',    // 'search' or 'static' (playing favorites/history)
  page: 1, seed: 0, seen: new Set(),
  loading: false, exhausted: false, blockedUntil: 0,
};
let histTimer = 0;
let toastTimer = 0;

// ---------------------------------------------------------------- the feed
const feed = new Feed($('feed'), {
  getSettings: () => settings,
  onCurrentChange,
  onNearEnd: () => loadMore(),
  onProgress,
  onDoubleTap,
  onUnlock: () => { $('sound-hint').hidden = true; },
});

// ---------------------------------------------------------------- beat bar (optional)
const beat = new Beat(() => settings);
function updateBeatUI() {
  $('btn-beat').hidden = !settings.beatOn;
  $('btn-beat').classList.toggle('paused', beat.reasons.has('user'));
}
function refreshBeatForm() {
  $('beat-k-val').textContent = Number(settings.beatK).toFixed(1);
  drawCurve($('beat-curve'), settings);
}

// The list of random events in Settings is built from the table in events.js
function buildEventsUI() {
  $('events-ui').innerHTML = EVENT_DEFS.map((def) => {
    const cfg = eventCfg(settings, def);
    const fields = def.params.map((p) =>
      `<label>${esc(p.label)}</label>` +
      `<input type="number" inputmode="decimal" data-ev="${def.id}" data-key="${p.key}" ` +
      `min="${p.min}" max="${p.max}" step="${p.step}" value="${cfg[p.key]}">`).join('');
    return `<div class="event-item">` +
      `<label class="check"><input type="checkbox" data-ev="${def.id}" data-key="on"${cfg.on ? ' checked' : ''}> ${esc(def.name)}</label>` +
      `<details class="event-details"><summary>⚙️ Settings for ${esc(def.name)}</summary>` +
      `<p class="muted">${esc(def.about)}</p>${fields}</details></div>`;
  }).join('');
}

function onCurrentChange(post) {
  if (post.local) {                                  // a video you imported yourself
    $('info-artist').textContent = post.title;
    $('info-meta').textContent = 'Imported';
    $('btn-open').hidden = true;                     // there is no web page to open
  } else {
    $('info-artist').textContent = post.artists && post.artists.length
      ? post.artists.slice(0, 2).join(', ') : 'unknown artist';
    const site = (SOURCES[post.source] || {}).name || post.source;
    $('info-meta').textContent = `▲ ${post.score ?? 0} · ${String(post.rating).toUpperCase()} · ${site}`
      + (post.discovered ? ` · ✨ ${post.discoveredVia}` : '');
    $('btn-open').hidden = false;
    $('btn-open').href = post.postUrl;
  }
  updateFavButton(post);
  clearTimeout(histTimer);                           // only count it if you stay 1.5s
  if (!post.local) histTimer = setTimeout(() => addHistory(post), 1500);
}

function onProgress(cur, dur) {
  if (!isFinite(dur) || dur <= 0) return;
  $('time-cur').textContent = formatTime(cur);
  $('time-dur').textContent = formatTime(dur);
  $('seek').value = Math.round((cur / dur) * 1000);
}

// ---------------------------------------------------------------- searching + loading
function startSearch() {
  state.gen++;
  state.mode = 'search';
  state.page = 1;
  state.seed = Math.floor(Math.random() * 1e9);
  state.seen.clear();
  state.exhausted = false;
  state.loading = false;
  state.blockedUntil = 0;
  if (settings.beatResetOnSearch) { beat.restartNow(); updateBeatUI(); }
  profile.counts.clear(); profile.n = 0;
  feed.clear();
  updateQueryLabel();
  showStatus('Loading videos…', { spinner: true });
  loadMore();
}

// ---------------------------------------------------------------- discovery ("more like my favorites")
const profile = { counts: new Map(), n: 0 };   // how often each tag shows up in your favorites
const IGNORE = new Set(DISCOVER_IGNORE_TAGS);

function favUserFromQuery() {
  const m = /(?:^|\s)fav:(\S+)/i.exec(settings.query || '');
  return m ? m[1] : null;
}

function learnFrom(posts) {
  for (const p of posts) {
    profile.n++;
    const counted = new Set();
    for (const group of Object.values(p.tagGroups || {})) {
      for (const t of group) {
        if (IGNORE.has(t) || /^\d{4}$/.test(t) || counted.has(t)) continue;   // skip years like 2025
        counted.add(t);
        profile.counts.set(t, (profile.counts.get(t) || 0) + 1);
      }
    }
  }
}

// Picks tags at random; tags that appear more in your favorites are picked more often.
function pickTaste(howMany) {
  const minCount = Math.max(2, Math.floor(profile.n * 0.08));   // must appear in ~8% of favorites
  const pool = [...profile.counts].filter(([, c]) => c >= minCount);
  const picked = [];
  while (picked.length < howMany && pool.length) {
    const total = pool.reduce((s, [, c]) => s + c, 0);
    let r = Math.random() * total;
    let idx = 0;
    for (; idx < pool.length - 1; idx++) { r -= pool[idx][1]; if (r <= 0) break; }
    picked.push(pool[idx][0]);
    pool.splice(idx, 1);
  }
  return picked;
}

function acceptable(p, blacklist) {
  return !state.seen.has(postKey(p)) && !matchesBlacklist(p, blacklist)
    && (p.score ?? 0) >= (settings.minScore || 0);
}

async function fetchDiscovery(want, user, blacklist, gen) {
  const out = [];
  for (let attempt = 0; attempt < 2 && out.length < want; attempt++) {
    const tags = pickTaste(2);          // 1 = broader results, 3 = narrower
    if (tags.length < 2) break;         // not enough favorites loaded to learn from yet
    try {
      const posts = await src().fetchDiscover({
        tags, excludeUser: user, limit: Math.min(40, want * 3 + 5), settings,
        search: { blacklist: settings.blacklist, ratings: settings.ratings, minScore: settings.minScore },
      });
      if (gen !== state.gen) return [];
      for (const p of posts) {
        if (out.length >= want) break;
        if (!acceptable(p, blacklist)) continue;
        p.discovered = true;
        p.discoveredVia = tags.join(' + ');
        state.seen.add(postKey(p));
        out.push(p);
      }
    } catch (e) { console.warn('Discovery failed:', e); break; }   // never break the normal feed
  }
  return out;
}

// Slots discovery videos in between your favorites
async function addDiscovery(favs, blacklist, gen) {
  const user = favUserFromQuery();
  if (!settings.discover || !user || !src().fetchDiscover || !favs.length) return favs;
  learnFrom(favs);
  const pct = Math.min(60, Math.max(5, settings.discoverPercent || 25));
  const want = Math.max(1, Math.round((favs.length * pct) / (100 - pct)));
  const found = await fetchDiscovery(want, user, blacklist, gen);
  const every = Math.max(1, Math.round((100 - pct) / pct));   // one discovery after every N favorites
  const out = [];
  let d = 0;
  favs.forEach((p, i) => {
    out.push(p);
    if (d < found.length && (i + 1) % every === 0) out.push(found[d++]);
  });
  return out.concat(found.slice(d));
}

async function loadMore() {
  if (state.mode !== 'search' || state.loading || state.exhausted) return;
  if (settings.importMode === 'only') return loadMoreImports();   // just your own videos: no website needed
  if (Date.now() < state.blockedUntil) return;
  state.loading = true;
  const gen = state.gen;
  try {
    const blacklist = parseBlacklist(settings.blacklist);
    let added = 0;
    for (let tries = 0; added === 0 && !state.exhausted && tries < 4; tries++) {
      const res = await src().fetchPage({
        search: { tags: settings.query, blacklist: settings.blacklist, ratings: settings.ratings,
                  sort: settings.sort, seed: state.seed, minScore: settings.minScore },
        page: state.page,
        settings,
      });
      if (gen !== state.gen) return;                 // a newer search started
      state.page++;
      if (!res.hasMore) state.exhausted = true;
      const fresh = res.posts.filter((p) => acceptable(p, blacklist));
      fresh.forEach((p) => state.seen.add(postKey(p)));  // never show the same video twice
      if (fresh.length) {
        const found = await addDiscovery(fresh, blacklist, gen);
        const mixed = await mixImports(found);             // your imported videos, if you chose "mix in"
        if (gen !== state.gen) return;
        feed.add(mixed);
        added += mixed.length;
        hideStatus();
      }
    }
    if (gen === state.gen && feed.count() === 0) {
      showStatus('No videos found. Try different tags, or allow more content ratings.', { edit: true });
    }
  } catch (err) {
    handleError(err, gen);
  } finally {
    if (gen === state.gen) state.loading = false;
  }
}

function handleError(err, gen) {
  if (gen !== state.gen) return;
  if (err.kind === 'end') {
    state.exhausted = true;
    if (feed.count() === 0) showStatus('No videos found for this search.', { edit: true });
    else toast('That is all the results for this search.');
    return;
  }
  state.blockedUntil = Date.now() + (err.kind === 'rate' ? 15000 : 8000);   // back off
  const msg = friendlyError(err);
  if (feed.count() === 0) showStatus(msg, { retry: true, edit: true });
  else toast(msg);
}

function friendlyError(err) {
  switch (err.kind) {
    case 'rate': return 'The site says we are going too fast (rate limited). Wait a few seconds, then try again.';
    case 'network': return 'Could not reach the site. Check your internet. If other sites work, the browser may be blocking the request. See the troubleshooting list.';
    case 'auth': return 'The site refused the request (401/403). If you entered a username and API key in Settings, check them. Otherwise the site may be blocking requests it cannot identify.';
    case 'toomany': return err.message;
    case 'http': return `The site returned an error (${err.status}). Try again in a bit.`;
    default: return 'Something went wrong: ' + (err.message || err);
  }
}

// Play a saved list (favorites / history) in the same swipe feed
function playList(label, posts, index) {
  state.gen++;
  state.mode = 'static';
  state.loading = false;
  feed.clear();
  hideStatus();
  $('query-label').textContent = label;
  feed.add(posts);
  feed.scrollToIndex(index);
}

function updateQueryLabel() {
  const sort = (src().sorts.find((s) => s.id === settings.sort) || {}).label || '';
  const min = settings.minScore > 0 ? ` · ${settings.minScore}+` : '';
  let label = settings.importMode === 'only' ? 'Imported videos' : (settings.query || 'all videos') + ' · ' + sort + min;
  if (settings.importMode === 'mix') label += ' + imports';
  $('query-label').textContent = label;
}

// ---------------------------------------------------------------- status + toast
let statusEditPanel = 'panel-search';
function showStatus(text, { spinner = false, retry = false, edit = false, editLabel = 'Edit search', editPanel = 'panel-search' } = {}) {
  $('status').hidden = false;
  document.body.classList.add('empty');
  $('status-text').textContent = text;
  $('status-spinner').hidden = !spinner;
  $('status-retry').hidden = !retry;
  $('status-edit').hidden = !edit;
  $('status-edit').textContent = editLabel;
  statusEditPanel = editPanel;
}
function hideStatus() { $('status').hidden = true; document.body.classList.remove('empty'); }
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}
$('status-retry').addEventListener('click', () => {
  state.blockedUntil = 0;
  if (feed.count() === 0) startSearch(); else loadMore();
});
$('status-edit').addEventListener('click', () => openPanel(statusEditPanel));

// ---------------------------------------------------------------- favorites
function updateFavButton(post) {
  const on = isFavorite(post);
  $('btn-fav').textContent = on ? '♥' : '♡';
  $('btn-fav').classList.toggle('on', on);
}
function syncFavorite(post) {
  if (!settings.syncFavorites) return;
  const s = SOURCES[post.source];
  if (s && s.favorite) s.favorite(post, settings).catch(() => toast('Saved here, but could not save to your site account.'));
}
function onDoubleTap(post) {                // double-tap only ever ADDS
  if (post.local) { toast('Imported videos are already saved in your library'); return; }
  if (addFavorite(post)) syncFavorite(post);
  updateFavButton(post);
}
$('btn-fav').addEventListener('click', () => {
  const p = feed.getCurrent();
  if (!p) return;
  if (p.local) { toast('Imported videos are already saved in your library'); return; }
  if (toggleFavorite(p)) syncFavorite(p);
  updateFavButton(p);
});

// ---------------------------------------------------------------- audio / speed / loop / seek buttons
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
function updateAudioUI() {
  $('btn-mute').textContent = (settings.muted || settings.volume === 0) ? '🔇' : '🔊';
  $('volume').value = settings.volume;
  $('btn-speed').textContent = settings.speed + '×';
  $('btn-loop').textContent = settings.loop ? '🔁 Loop' : '⏭ Next';
}
$('btn-mute').addEventListener('click', () => {
  if (settings.volume === 0) settings.volume = 1;
  settings.muted = !settings.muted;
  saveSettings(); feed.applyAudioCurrent(); updateAudioUI();
});
$('volume').addEventListener('input', () => {
  settings.volume = Number($('volume').value);
  settings.muted = false;
  saveSettings(); feed.applyAudioCurrent(); updateAudioUI();
});
$('btn-speed').addEventListener('click', () => {
  settings.speed = SPEEDS[(SPEEDS.indexOf(settings.speed) + 1) % SPEEDS.length];
  saveSettings(); feed.applySpeedCurrent(); updateAudioUI(); syncSettingsForm();
});
$('btn-loop').addEventListener('click', () => {
  settings.loop = !settings.loop;
  saveSettings(); updateAudioUI(); syncSettingsForm();
  toast(settings.loop ? 'Videos will loop' : 'Videos will move to the next one');
});

// ----- Fullscreen + hide controls -----
function inFullscreen() { return !!document.fullscreenElement; }
function toggleFullscreen(want) {
  if (want === undefined) want = !inFullscreen();
  if (want && !inFullscreen()) {
    const el = document.documentElement;
    if (el.requestFullscreen) {
      el.requestFullscreen({ navigationUI: 'hide' }).catch(() => toast('This browser would not go fullscreen'));
    } else {
      toast('Fullscreen is not supported in this browser');
    }
  } else if (!want && inFullscreen()) {
    document.exitFullscreen().catch(() => {});
  }
}
// Keeps the ⛶ button's color in sync, even if you leave fullscreen with the Back gesture
document.addEventListener('fullscreenchange', () => {
  $('btn-full').classList.toggle('on', inFullscreen());
});
$('btn-full').addEventListener('click', () => toggleFullscreen());
$('btn-hideui').addEventListener('click', () => {
  const hide = !document.body.classList.contains('ui-hidden');
  document.body.classList.toggle('ui-hidden', hide);
  toggleFullscreen(hide);   // delete this line if you want 👁 to hide the controls only
});

const seek = $('seek');
seek.addEventListener('pointerdown', () => feed.setScrubbing(true));
['pointerup', 'pointercancel', 'change'].forEach((ev) => seek.addEventListener(ev, () => feed.setScrubbing(false)));
seek.addEventListener('input', () => {
  feed.seekFraction(seek.value / 1000);
  const v = feed.currentVideo();
  if (v) $('time-cur').textContent = formatTime(v.currentTime);
});

// ---------------------------------------------------------------- panels
const PANELS = ['panel-search', 'panel-settings', 'panel-favs', 'panel-history', 'panel-tags', 'panel-imports'];
let openId = null;
const RENDER = {
  'panel-search': () => { fillSearchForm(); renderPresets(); },
  'panel-settings': refreshBeatForm,
  'panel-favs': renderFavs,
  'panel-history': renderHistory,
  'panel-tags': renderTags,
  'panel-imports': renderImports,
};
function openPanel(id) {
  beat.suspend('panel', true);                         // the beat bar pauses while a panel is open
  PANELS.forEach((p) => { $(p).hidden = p !== id; });
  $(id).scrollTop = 0;
  if (!openId) history.pushState({ panel: id }, '');   // so the phone's Back button closes the panel
  openId = id;
  if (RENDER[id]) RENDER[id]();
}
function closePanel() { if (openId) history.back(); }
window.addEventListener('popstate', () => {
  PANELS.forEach((p) => { $(p).hidden = true; });
  openId = null;
  beat.suspend('panel', false);
});
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closePanel));
$('btn-search').addEventListener('click', () => openPanel('panel-search'));
$('btn-favs').addEventListener('click', () => openPanel('panel-favs'));
$('btn-history').addEventListener('click', () => openPanel('panel-history'));
$('btn-settings').addEventListener('click', () => openPanel('panel-settings'));
$('btn-tags').addEventListener('click', () => { if (feed.getCurrent()) openPanel('panel-tags'); });

// ---------------------------------------------------------------- search panel
function fillSearchForm() {
  $('search-input').value = settings.query;
  const sel = $('search-sort');
  sel.innerHTML = src().sorts.map((s) => `<option value="${s.id}">${esc(s.label)}</option>`).join('');
  sel.value = settings.sort;
  $('rate-s').checked = settings.ratings.s;
  $('rate-q').checked = settings.ratings.q;
  $('rate-e').checked = settings.ratings.e;
  $('search-minscore').value = settings.minScore > 0 ? settings.minScore : '';
  $('search-import').value = settings.importMode;
}
function readSearchForm() {
  settings.query = $('search-input').value.trim();
  settings.sort = $('search-sort').value;
  settings.ratings = { s: $('rate-s').checked, q: $('rate-q').checked, e: $('rate-e').checked };
  if (!settings.ratings.s && !settings.ratings.q && !settings.ratings.e) settings.ratings.s = true;
  settings.minScore = Math.max(0, parseInt($('search-minscore').value, 10) || 0);
  settings.importMode = $('search-import').value;
  saveSettings();
}
$('rate-e').addEventListener('change', (e) => {
  if (e.target.checked && !settings.ratings.e &&
      !confirm('Explicit content can include adult material. Turn it on?')) e.target.checked = false;
});
function runSearchFromForm() { readSearchForm(); closePanel(); startSearch(); }
$('search-go').addEventListener('click', runSearchFromForm);
$('search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearchFromForm(); });

function searchForTag(tag) { settings.query = tag; saveSettings(); closePanel(); startSearch(); }

// Saved searches
function renderPresets() {
  const ps = getPresets();
  $('preset-list').innerHTML = ps.length
    ? ps.map((p, i) => `<span class="chip"><button data-apply="${i}">${esc(p.name)}</button>` +
        `<button class="x" data-del="${i}" aria-label="Delete">✕</button></span>`).join('')
    : '<span class="muted">None yet. Fill in a search above and press "Save as preset".</span>';
}
$('preset-save').addEventListener('click', () => {
  readSearchForm();
  const name = (prompt('Name for this saved search:', settings.query || 'My search') || '').trim();
  if (!name) return;
  addPreset({ name, query: settings.query, sort: settings.sort, ratings: { ...settings.ratings }, minScore: settings.minScore });
  renderPresets();
});
$('preset-list').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const ps = getPresets();
  if (b.dataset.del !== undefined) { deletePreset(ps[Number(b.dataset.del)].name); renderPresets(); }
  else if (b.dataset.apply !== undefined) {
    const p = ps[Number(b.dataset.apply)];
    settings.query = p.query; settings.sort = p.sort; settings.ratings = { ...p.ratings };
    settings.minScore = p.minScore || 0;
    saveSettings(); closePanel(); startSearch();
  }
});

// ---------------------------------------------------------------- settings panel
const boundWriters = [];
function bind(id, key, kind = 'text') {
  const el = $(id);
  const writeToForm = () => { if (kind === 'checkbox') el.checked = !!settings[key]; else el.value = settings[key]; };
  el.addEventListener('input', () => {
    settings[key] = kind === 'checkbox' ? el.checked : kind === 'number' ? Number(el.value) : el.value;
    saveSettings();
  });
  boundWriters.push(writeToForm);
  writeToForm();
}
function syncSettingsForm() { boundWriters.forEach((f) => f()); }

$('set-source').innerHTML = Object.values(SOURCES).map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
bind('set-source', 'source');
bind('set-loop', 'loop', 'checkbox');
bind('set-speed', 'speed', 'number');
bind('set-datasaver', 'dataSaver', 'checkbox');
bind('set-discover', 'discover', 'checkbox');
bind('set-discover-pct', 'discoverPercent', 'number');
bind('set-credits-on', 'creditsRuleOn', 'checkbox');
bind('set-credits', 'creditsTags');
bind('set-blacklist', 'blacklist');
bind('set-user', 'username');
bind('set-key', 'apiKey');
bind('set-sync', 'syncFavorites', 'checkbox');
bind('set-proxy', 'proxyUrl');
bind('set-import-pct', 'importMixPercent', 'number');
bind('set-import-skip', 'importSkipRule', 'checkbox');

// Beat bar settings
bind('set-beat-on', 'beatOn', 'checkbox');
bind('set-beat-minutes', 'beatMinutes', 'number');
bind('set-beat-pace-start', 'beatPaceStart', 'number');
bind('set-beat-pace-end', 'beatPaceEnd', 'number');
bind('set-beat-k', 'beatK', 'number');
bind('set-beat-step-sec', 'beatStepSec', 'number');
bind('set-beat-step-size', 'beatStepSize', 'number');
bind('set-beat-travel', 'beatTravel', 'number');
bind('set-beat-pos', 'beatPos');
bind('set-beat-size', 'beatSize', 'number');
bind('set-beat-color', 'beatColor');
bind('set-beat-glow', 'beatGlow', 'number');
bind('set-beat-vibrate', 'beatVibrate', 'checkbox');
bind('set-beat-readout', 'beatReadout', 'checkbox');
bind('set-beat-reset', 'beatResetOnSearch', 'checkbox');

// Random events settings
bind('set-events-on', 'eventsOn', 'checkbox');
bind('set-event-interval', 'eventInterval', 'number');
bind('set-event-chance', 'eventChance', 'number');
bind('set-event-banner', 'eventBanner', 'checkbox');
bind('set-event-messages', 'eventMessages');

['set-beat-on', 'set-beat-minutes', 'set-beat-pace-start', 'set-beat-pace-end', 'set-beat-k',
 'set-beat-step-sec', 'set-beat-step-size', 'set-beat-travel', 'set-beat-pos', 'set-beat-size',
 'set-beat-color', 'set-beat-glow', 'set-beat-vibrate', 'set-beat-readout',
 'set-events-on', 'set-event-banner']
  .forEach((id) => $(id).addEventListener('input', () => { beat.apply(); updateBeatUI(); refreshBeatForm(); }));

// Each event's own on/off box and numbers (they are created by buildEventsUI)
$('events-ui').addEventListener('input', (e) => {
  const el = e.target;
  const id = el.dataset.ev;
  const key = el.dataset.key;
  if (!id || !key) return;
  settings.events = settings.events || {};
  settings.events[id] = settings.events[id] || {};
  settings.events[id][key] = key === 'on' ? el.checked : Number(el.value);
  saveSettings();
});
$('btn-event-now').addEventListener('click', () => {
  const r = beat.triggerEvent();
  if (r === 'off') toast('Turn on the beat bar and random events first');
  else if (r === 'none') toast('Tick at least one event first');
  else toast('Event started. Close Settings to watch it.');
});

$('btn-beat').addEventListener('click', () => {
  const paused = beat.toggleUser();
  updateBeatUI();
  toast(paused ? 'Beat paused' : 'Beat running');
});
$('btn-beat-restart').addEventListener('click', () => {
  beat.restartNow(); updateBeatUI(); toast('Session restarted');
});

$('set-loop').addEventListener('input', updateAudioUI);
$('set-speed').addEventListener('input', () => { feed.applySpeedCurrent(); updateAudioUI(); });
$('set-source').addEventListener('input', () => {
  settings.sort = src().sorts[0].id; saveSettings(); toast('Source changed. Run a new search.');
});

$('btn-clear-history').addEventListener('click', () => {
  if (confirm('Clear your watch history?')) { clearHistory(); toast('History cleared'); }
});
$('btn-reset').addEventListener('click', () => {
  if (!confirm('Reset all settings to the defaults? (Favorites and saved searches are kept.)')) return;
  resetSettings(); syncSettingsForm(); updateAudioUI();
  buildEventsUI();
  beat.apply(); updateBeatUI(); refreshBeatForm();
  toast('Settings reset');
});

// Credits tag finder: asks the site what tags really exist
$('tagfind-go').addEventListener('click', async () => {
  const q = $('tagfind-q').value.trim();
  if (!q) return;
  const box = $('tagfind-results');
  box.textContent = 'Searching…';
  try {
    const tags = await src().searchTags(q, settings);
    box.innerHTML = tags.length
      ? tags.map((t) => `<span class="chip"><button data-tag="${esc(t.name)}">${esc(t.name)} <small>(${t.count})</small></button></span>`).join('')
      : 'No matching tags.';
  } catch (err) { box.textContent = friendlyError(err); }
});
$('tagfind-results').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tag]');
  if (!b) return;
  const ta = $('set-credits');
  if (!parseList(ta.value).includes(b.dataset.tag)) {
    ta.value = (ta.value.trim() + ' ' + b.dataset.tag).trim();
    ta.dispatchEvent(new Event('input'));
    toast('Added ' + b.dataset.tag);
  }
});

// ---------------------------------------------------------------- favorites / history / tags panels
function renderFavs() {
  const favs = getFavorites();
  $('fav-label').textContent = favs.length ? `${favs.length} saved. Tap one to watch it.` : '';
  $('fav-grid').innerHTML = favs.length
    ? favs.map((p, i) => `<div class="grid-item"><button class="thumb" data-i="${i}">` +
        `<img src="${esc(p.posterUrl)}" alt="" loading="lazy"></button>` +
        `<button class="rm" data-rm="${i}" aria-label="Remove">✕</button></div>`).join('')
    : '<p class="muted">Nothing here yet. Double-tap a video or press ♥ to save it.</p>';
}
$('fav-grid').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const favs = getFavorites();
  if (b.dataset.rm !== undefined) { removeFavorite(favs[Number(b.dataset.rm)]); renderFavs(); const c = feed.getCurrent(); if (c) updateFavButton(c); }
  else if (b.dataset.i !== undefined) { const list = [...favs]; closePanel(); playList('Favorites', list, Number(b.dataset.i)); }
});

function renderHistory() {
  const h = getHistory();
  $('history-list').innerHTML = h.length
    ? h.map((p, i) => `<button class="list-item" data-i="${i}"><img src="${esc(p.posterUrl)}" alt="" loading="lazy">` +
        `<span>${esc((p.artists && p.artists[0]) || 'unknown artist')}<br><small class="muted">▲ ${p.score ?? 0} · #${p.id}</small></span></button>`).join('')
    : '<p class="muted">Nothing watched yet.</p>';
}
$('history-list').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-i]');
  if (b) { const list = [...getHistory()]; closePanel(); playList('History', list, Number(b.dataset.i)); }
});

const TAG_GROUPS = { artist: 'Artist', copyright: 'Copyright', character: 'Character',
                     species: 'Species', general: 'General', lore: 'Lore', meta: 'Meta' };
function renderTags() {
  const p = feed.getCurrent();
  const box = $('tags-body');
  if (!p) { box.textContent = 'No video selected.'; return; }
  if (p.local) { box.textContent = 'Imported videos have no tags.'; return; }
  box.innerHTML = Object.entries(TAG_GROUPS).map(([k, label]) => {
    const tags = (p.tagGroups || {})[k] || [];
    if (!tags.length) return '';
    return `<h3>${label}</h3><div class="chips">` +
      tags.map((t) => `<span class="chip"><button data-tag="${esc(t)}">${esc(t)}</button></span>`).join('') + '</div>';
  }).join('');
}
$('tags-body').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tag]');
  if (b) searchForTag(b.dataset.tag);
});

// ---------------------------------------------------------------- imported videos
let importBag = [];            // imported videos not shown yet in this round
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const fmtSize = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB'
  : b >= 1048576 ? Math.round(b / 1048576) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

// Takes up to n DIFFERENT imported videos, in random order. When all have been used, it reshuffles.
async function takeImports(n) {
  const lib = getLibrary();
  n = Math.min(n, lib.length);
  const out = [];
  for (let guard = 0; out.length < n && guard < n * 4 + 8; guard++) {
    if (!importBag.length) importBag = shuffle(lib.map((m) => m.id));
    const id = importBag.pop();
    if (out.some((p) => p.id === id)) continue;
    const post = await getPost(id);
    if (post) out.push(post);
  }
  return out;
}

// "Mix in" mode: spreads imported videos evenly between the site's videos
async function mixImports(posts) {
  if (settings.importMode !== 'mix' || !getLibrary().length) return posts;
  const pct = Math.min(90, Math.max(5, Number(settings.importMixPercent) || 25));
  const want = Math.max(1, Math.round((posts.length * pct) / (100 - pct)));
  const imports = await takeImports(want);
  if (!imports.length) return posts;
  const every = Math.max(1, Math.round(posts.length / imports.length));
  const out = [];
  let k = 0;
  posts.forEach((p, i) => {
    out.push(p);
    if (k < imports.length && (i + 1) % every === 0) out.push(imports[k++]);
  });
  return out.concat(imports.slice(k));
}

// "Only imported" mode: endless, reshuffled each time you have seen them all
async function loadMoreImports() {
  if (state.loading) return;
  const lib = getLibrary();
  if (!lib.length) {
    showStatus('You have not imported any videos yet. Add some, then search again.',
      { edit: true, editLabel: 'Add videos', editPanel: 'panel-imports' });
    return;
  }
  state.loading = true;
  const gen = state.gen;
  try {
    const posts = await takeImports(Math.min(lib.length, 10));
    if (gen !== state.gen) return;
    if (posts.length) { feed.add(posts); hideStatus(); }
    else if (feed.count() === 0) showStatus('Could not open your imported videos.', { retry: true });
  } finally {
    if (gen === state.gen) state.loading = false;
  }
}

// The "Imported videos" panel
async function renderImports() {
  const lib = getLibrary();
  $('import-list').innerHTML = lib.length
    ? lib.map((m) => `<div class="import-item"><img src="${esc(m.thumb)}" alt="">` +
        `<div class="import-meta"><div class="import-name">${esc(m.name)}</div>` +
        `<div class="muted">${fmtSize(m.size)} · ${m.duration ? formatTime(m.duration) : 'length unknown'}</div></div>` +
        `<button class="btn" data-del="${esc(m.id)}">Remove</button></div>`).join('')
    : '<p class="muted">Nothing imported yet.</p>';
  $('btn-import-clear').hidden = !lib.length;
  if (!importsAvailable()) {
    $('import-status').textContent = 'Storing videos is not available in this browser mode (private windows often block it).';
  }
  const info = await storageInfo();
  $('import-storage').textContent = info
    ? `This site is using ${fmtSize(info.usage)} of about ${fmtSize(info.quota)} available on this device.` : '';
}

async function importFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  requestPersist();                                  // asks the browser to keep the files safe
  const res = await addFiles(files, (i, n, name) => {
    $('import-status').textContent = `Importing ${i} of ${n}: ${name}`;
  });
  $('import-status').textContent = res.failed.length
    ? 'Could not import: ' + res.failed.map((f) => `${f.name} (${f.reason})`).join('; ') : '';
  toast(res.added ? `Imported ${res.added} video${res.added > 1 ? 's' : ''}` : 'Nothing was imported');
  if (openId === 'panel-imports') renderImports();
}

$('btn-open-imports').addEventListener('click', () => openPanel('panel-imports'));
$('btn-import-pick').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';                               // lets you pick the same file again later
  await importFiles(files);
});
$('import-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-del]');
  if (!b) return;
  await removeItem(b.dataset.del);
  importBag = importBag.filter((id) => id !== b.dataset.del);
  renderImports();
});
$('btn-import-clear').addEventListener('click', async () => {
  if (!confirm('Remove all imported videos from this device?')) return;
  await clearAll();
  importBag = [];
  renderImports();
});

// Drag and drop (computer): drop video files anywhere on the page
const dragHasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
window.addEventListener('dragover', (e) => { if (dragHasFiles(e)) { e.preventDefault(); $('import-drop').classList.add('over'); } });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('import-drop').classList.remove('over'); });
window.addEventListener('drop', (e) => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  $('import-drop').classList.remove('over');
  importFiles(e.dataTransfer.files);
});

// ---------------------------------------------------------------- go!
updateAudioUI();
$('sound-hint').hidden = settings.muted;
buildEventsUI();
beat.apply();
updateBeatUI();
refreshBeatForm();
// Load the list of imported videos first (it is quick), but never wait more than 3 seconds for it
Promise.race([initImports(), new Promise((r) => setTimeout(r, 3000))]).then(() => startSearch());

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Service worker failed:', err));
}
