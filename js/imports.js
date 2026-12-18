// Imported videos: video files you add yourself. They are stored inside this browser
// (IndexedDB) on this device. Nothing is uploaded anywhere.

const DB_NAME = 'bsf-imports';
let db = null;
let library = [];          // one small record per video (name, size, length, thumbnail), newest first
const urls = new Map();    // video id -> temporary address the <video> tag can play

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|ogv|3gp|avi)$/i;
export const isVideoFile = (f) => (f.type && f.type.startsWith('video/')) || VIDEO_EXT.test(f.name || '');

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const txDone = (t) => new Promise((res, rej) => {
  t.oncomplete = () => res();
  t.onerror = () => rej(t.error);
  t.onabort = () => rej(t.error);
});

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('meta', { keyPath: 'id' });     // the small records
      req.result.createObjectStore('blobs', { keyPath: 'id' });    // the video files themselves
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
}

// Call once when the app starts. Returns false if this browser can't store files (e.g. some private modes).
export async function initImports() {
  try {
    db = await openDb();
    const all = await reqP(db.transaction('meta').objectStore('meta').getAll());
    library = all.sort((a, b) => b.addedAt - a.addedAt);
    return true;
  } catch (e) {
    console.warn('Imported videos are not available:', e);
    db = null;
    library = [];
    return false;
  }
}

export const importsAvailable = () => !!db;
export const getLibrary = () => library;

// Reads the video's length and size and grabs a small picture from near the start.
// If the browser can't open the file, this fails, which also means it couldn't play it later.
function probe(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'metadata';
    v.playsInline = true;
    let done = false;
    const finish = (err, data) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
      if (err) reject(err); else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('took too long to open')), 20000);
    v.onerror = () => finish(new Error('this browser cannot play that kind of video'));
    v.onloadedmetadata = () => {
      const dur = v.duration;
      v.currentTime = isFinite(dur) && dur > 0 ? Math.min(dur * 0.1, 5) : 0.5;
    };
    v.onseeked = () => {
      try {
        const w = v.videoWidth || 320, h = v.videoHeight || 180;
        const scale = Math.min(1, 240 / Math.max(w, h));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * scale));
        c.height = Math.max(1, Math.round(h * scale));
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        finish(null, {
          duration: isFinite(v.duration) ? v.duration : 0,
          width: w, height: h,
          thumb: c.toDataURL('image/jpeg', 0.7),
        });
      } catch (e) { finish(e); }
    };
    v.src = url;
  });
}

// Adds files. Returns { added: number, failed: [{ name, reason }] }
export async function addFiles(files, onProgress) {
  const out = { added: 0, failed: [] };
  if (!db) {
    files.forEach((f) => out.failed.push({ name: f.name, reason: 'storage is not available in this browser mode' }));
    return out;
  }
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (onProgress) onProgress(i + 1, files.length, f.name);
    if (!isVideoFile(f)) { out.failed.push({ name: f.name, reason: 'not a video file' }); continue; }
    try {
      const info = await probe(f);
      const meta = { id: newId(), name: f.name, size: f.size, type: f.type || '', addedAt: Date.now(), ...info };
      const t = db.transaction(['meta', 'blobs'], 'readwrite');
      t.objectStore('blobs').put({ id: meta.id, blob: f });
      t.objectStore('meta').put(meta);
      await txDone(t);
      library.unshift(meta);
      out.added++;
    } catch (e) {
      out.failed.push({
        name: f.name,
        reason: e && e.name === 'QuotaExceededError' ? 'not enough storage space' : (e && e.message) || 'failed',
      });
    }
  }
  return out;
}

// Turns a stored video into the same kind of "post" the feed already plays
export async function getPost(id) {
  const meta = library.find((m) => m.id === id);
  if (!meta || !db) return null;
  let url = urls.get(id);
  if (!url) {
    const rec = await reqP(db.transaction('blobs').objectStore('blobs').get(id));
    if (!rec) return null;
    url = URL.createObjectURL(rec.blob);
    urls.set(id, url);
  }
  const ext = ((meta.name.match(/\.([a-z0-9]+)$/i) || [])[1] || '').toLowerCase();
  return {
    source: 'local', local: true, id, title: meta.name,
    url, saverUrl: null, posterUrl: meta.thumb || '', ext,
    score: 0, favCount: 0, rating: '?',
    artists: [meta.name], tagGroups: { general: [] }, postUrl: '',
  };
}

export async function removeItem(id) {
  if (!db) return;
  const t = db.transaction(['meta', 'blobs'], 'readwrite');
  t.objectStore('meta').delete(id);
  t.objectStore('blobs').delete(id);
  await txDone(t);
  if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); }
  library = library.filter((m) => m.id !== id);
}

export async function clearAll() {
  if (!db) return;
  const t = db.transaction(['meta', 'blobs'], 'readwrite');
  t.objectStore('meta').clear();
  t.objectStore('blobs').clear();
  await txDone(t);
  urls.forEach((u) => URL.revokeObjectURL(u));
  urls.clear();
  library = [];
}

// How much room this site is using in the browser's storage, if the browser says
export async function storageInfo() {
  try {
    const e = await navigator.storage.estimate();
    return { usage: e.usage || 0, quota: e.quota || 0 };
  } catch { return null; }
}

// Asks the browser not to throw the files away when space runs low
export async function requestPersist() {
  try { return await navigator.storage.persist(); } catch { return false; }
}
