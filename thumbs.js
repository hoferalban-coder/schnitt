// thumbs.js – Vorschaubilder für die Zeitleiste (mit einem versteckten Video-Element)

const store = new Map(); // url -> { interval, duration, frames: [], listeners: Set, done }
let queue = Promise.resolve();

export function get(url) { return store.get(url) || null; }

export function request(url, duration, onUpdate) {
  let e = store.get(url);
  if (e) { if (onUpdate) e.listeners.add(onUpdate); return e; }
  e = {
    interval: Math.max(0.5, duration / 40),
    duration,
    frames: [],
    listeners: new Set(onUpdate ? [onUpdate] : []),
    done: false,
  };
  store.set(url, e);
  queue = queue.then(() => generate(url, e)).catch(() => {}).then(() => { e.done = true; notify(e); });
  return e;
}

function notify(e) { for (const f of e.listeners) { try { f(); } catch (_) {} } }

function once(el, ev, ms) {
  return new Promise((res) => {
    const t = setTimeout(() => { done(); res(false); }, ms);
    const f = () => { done(); res(true); };
    function done() { clearTimeout(t); el.removeEventListener(ev, f); }
    el.addEventListener(ev, f);
  });
}

async function generate(url, e) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.setAttribute('muted', '');
  v.preload = 'auto';
  v.src = url;
  // iOS lädt Bilder erst nach play(); stumm ist das ohne Tippen erlaubt.
  const loaded = once(v, 'loadeddata', 10000);
  v.play().then(() => v.pause()).catch(() => {});
  if (!(await loaded)) { cleanup(v); return; }
  v.pause();
  const ar = v.videoWidth && v.videoHeight ? v.videoWidth / v.videoHeight : 16 / 9;
  const H = 96;
  const W = Math.round(H * Math.min(Math.max(ar, 0.5), 2));
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  const n = Math.max(1, Math.ceil(e.duration / e.interval));
  for (let i = 0; i < n; i++) {
    const t = Math.min(Math.max(0.01, e.duration - 0.05), i * e.interval + 0.01);
    const seeked = once(v, 'seeked', 5000);
    v.currentTime = t;
    if (!(await seeked)) break;
    // „cover“: Bild mittig zuschneiden
    const vw = v.videoWidth, vh = v.videoHeight;
    const s = Math.max(W / vw, H / vh);
    const dw = vw * s, dh = vh * s;
    try {
      g.drawImage(v, (W - dw) / 2, (H - dh) / 2, dw, dh);
      e.frames[i] = cv.toDataURL('image/jpeg', 0.6);
    } catch (_) { break; }
    if (i % 3 === 2 || i === n - 1) notify(e);
  }
  cleanup(v);
}

function cleanup(v) {
  try { v.pause(); v.removeAttribute('src'); v.load(); } catch (_) {}
}
