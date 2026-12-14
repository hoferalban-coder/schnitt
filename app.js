// app.js – Schnitt-App im Stil klassischer Handy-Schnittprogramme
// Versionsnummer (?v=…) in allen Importen, in index.html und sw.js gleich halten → nie alte und neue Dateien gemischt.
import * as engine from './engine.js?v=4';
import * as thumbs from './thumbs.js?v=4';
import { Preview } from './preview.js?v=4';
import { icon } from './icons.js?v=4';

const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

// ---------- Zustand ----------

const S = {
  clips: [],      // {id, url, kind, start, end, speed, volume, bright, contrast, sat, look, motion, fadeIn, fadeOut, trans}
  sounds: [],     // {id, url, srcStart, srcEnd, at, volume, fade}
  format: 'original',
  fit: 'cover',
  sel: null,      // {type: 'clip'|'sound', id}
  pps: 50,        // Pixel pro Sekunde
  loop: false,
  nextId: 1,
};
const media = new Map(); // url -> {file, url, duration, info, probe, isVideo, w, h}
const ui = new Map();    // item.id -> DOM-Referenzen

const FORMATS = [
  ['original', 'Original'], ['9:16', '9:16'], ['16:9', '16:9'], ['1:1', '1:1'], ['4:5', '4:5'],
];
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const PHOTO_DEFAULT = 3;      // Sekunden
const PHOTO_MAX = 600;
const isImg = (c) => c.kind === 'image';
const hasTrans = (c) => !!(c.trans && c.trans.type && c.trans.type !== 'none');

const soundLen = (s) => Math.max(0, s.srcEnd - s.srcStart);
const total = () => engine.totalLength(S.clips);
const segments = () => engine.timeline(S.clips);
function selected() {
  if (!S.sel) return null;
  const arr = S.sel.type === 'clip' ? S.clips : S.sounds;
  return arr.find((x) => x.id === S.sel.id) || null;
}
function selRange() {
  const it = selected();
  if (!it) return null;
  if (S.sel.type === 'clip') { const s = segments().find((x) => x.clip === it); return s ? { a: s.t0, b: s.t1 } : null; }
  return { a: it.at, b: Math.min(it.at + soundLen(it), total()) };
}

function fmt(s, dec = 1) {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r.toFixed(dec).padStart(dec ? 3 + dec : 2, '0')}`;
}
function fmtShort(s, step) {
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  if (step < 1) return `${m}:${r.toFixed(1).padStart(4, '0')}`;
  return `${m}:${String(Math.round(r)).padStart(2, '0')}`;
}

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) el.append(c.nodeType ? c : document.createTextNode(c));
  return el;
}

let toastTimer = 0;
function toast(msg) {
  document.querySelectorAll('.toast').forEach((t) => t.remove());
  const t = h('div', { class: 'toast' }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 2600);
}

function cssFilter(c) {
  const p = [];
  if (Math.abs(c.bright || 0) > 0.005) p.push(`brightness(${(1 + c.bright * 0.3).toFixed(3)})`);
  if (Math.abs(c.contrast || 0) > 0.005) p.push(`contrast(${(1 + c.contrast * 0.5).toFixed(3)})`);
  if (Math.abs(c.sat || 0) > 0.005) p.push(`saturate(${(1 + c.sat).toFixed(3)})`);
  return p.join(' ') || 'none';
}

function aspect() {
  const map = { '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1, '4:5': 4 / 5 };
  if (map[S.format]) return map[S.format];
  const c = S.clips[0];
  const m = c && media.get(c.url);
  if (m && m.info && m.info.video) return m.info.video.displayWidth / m.info.video.displayHeight;
  if (m && m.w && m.h) return m.w / m.h;
  return 16 / 9;
}

// ---------- Vorschau ----------

const preview = new Preview($('stageBox'), {
  clips: () => S.clips,
  sounds: () => S.sounds,
  fit: () => (S.fit === 'contain' ? 'contain' : 'cover'),
  filter: cssFilter,
  thumb: (clip, t) => thumbs.frameAt(clip.url, t),
}, {
  onTime: (T) => { updateTime(T); followScroll(T); },
  onPlay: (p) => { $('playBtn').innerHTML = icon(p ? 'pause' : 'play', 22); },
});

function sizeStage() {
  const st = $('stage');
  const box = $('stageBox');
  const W = st.clientWidth, H = st.clientHeight;
  if (!W || !H) return;
  const ar = aspect();
  let w = W, hh = W / ar;
  if (hh > H) { hh = H; w = H * ar; }
  box.style.width = Math.floor(w) + 'px';
  box.style.height = Math.floor(hh) + 'px';
}

function updateTime(T = preview.T) {
  $('time').textContent = `${fmt(T)} / ${fmt(total())}`;
}

// ---------- Verlauf (Rückgängig) ----------

const hist = { past: [], future: [] };
const snap = () => ({
  clips: S.clips.map((c) => ({ ...c, trans: c.trans ? { ...c.trans } : null })),
  sounds: S.sounds.map((s) => ({ ...s })),
  format: S.format, fit: S.fit,
});
let last = snap();
function commit() {
  const now = snap();
  if (JSON.stringify(now) === JSON.stringify(last)) return;
  hist.past.push(last);
  if (hist.past.length > 80) hist.past.shift();
  hist.future = [];
  last = now;
  updateHistBtns();
}
function restore(sn) {
  S.clips = sn.clips.map((c) => ({ ...c, trans: c.trans ? { ...c.trans } : null }));
  S.sounds = sn.sounds.map((s) => ({ ...s }));
  S.format = sn.format; S.fit = sn.fit;
  last = snap();
  if (S.sel && !selected()) S.sel = null;
  rebuild();
  updateHistBtns();
}
function undo() { if (!hist.past.length) return; preview.pause(); hist.future.push(snap()); restore(hist.past.pop()); }
function redo() { if (!hist.future.length) return; preview.pause(); hist.past.push(snap()); restore(hist.future.pop()); }
function updateHistBtns() {
  $('undoBtn').disabled = !hist.past.length;
  $('redoBtn').disabled = !hist.future.length;
}

// ---------- Dateien laden ----------

function loadMeta(file, url) {
  return new Promise((res) => {
    const isVideo = (file.type || '').startsWith('video') || /\.(mov|mp4|m4v|3gp|webm)$/i.test(file.name);
    const el = document.createElement(isVideo ? 'video' : 'audio');
    el.preload = 'metadata';
    el.muted = true;
    const done = (ok) => {
      clearTimeout(t);
      const r = { isVideo, duration: ok && isFinite(el.duration) ? el.duration : 0, w: el.videoWidth || 0, h: el.videoHeight || 0 };
      el.removeAttribute('src'); el.load();
      res(r);
    };
    const t = setTimeout(() => done(false), 12000);
    el.addEventListener('loadedmetadata', () => done(true), { once: true });
    el.addEventListener('error', () => done(false), { once: true });
    el.src = url;
  });
}

const isImageFile = (f) => (f.type || '').startsWith('image/') || /\.(jpe?g|png|heic|heif|webp|gif|bmp)$/i.test(f.name);

// Foto laden, richtig drehen (EXIF) und als JPEG speichern (HEIC & Co. kann ffmpeg nicht lesen).
async function loadPhoto(file) {
  const url0 = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url0;
    await img.decode();
    const w0 = img.naturalWidth, h0 = img.naturalHeight;
    const k = Math.min(1, 2880 / Math.max(w0, h0));
    const w = Math.max(2, Math.round(w0 * k / 2) * 2), hh = Math.max(2, Math.round(h0 * k / 2) * 2);
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = hh;
    const g = cv.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, w, hh);
    g.drawImage(img, 0, 0, w, hh);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.93));
    cv.width = cv.height = 1;
    if (!blob) return null;
    const jpg = new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
    const url = URL.createObjectURL(jpg);
    const info = { duration: 0, startTime: 0, video: null, audio: null, image: { width: w, height: hh } };
    const m = { file: jpg, url, info, isVideo: false, isImage: true, duration: PHOTO_MAX, w, h: hh, probe: Promise.resolve(info), thumb: null };
    // kleines Vorschaubild für die Zeitleiste
    const tc = document.createElement('canvas');
    tc.height = 96; tc.width = Math.max(1, Math.round(96 * w / hh));
    tc.getContext('2d').drawImage(img, 0, 0, tc.width, tc.height);
    m.thumb = tc.toDataURL('image/jpeg', 0.7);
    media.set(url, m);
    return m;
  } catch (e) {
    console.error(e);
    return null;
  } finally {
    URL.revokeObjectURL(url0);
  }
}

async function addMedia(file) {
  const url = URL.createObjectURL(file);
  const meta = await loadMeta(file, url);
  const m = { file, url, info: null, ...meta };
  media.set(url, m);
  m.probe = engine.probe(file).then((info) => {
    m.info = info;
    if (!m.duration && info.duration) m.duration = info.duration;
    return info;
  }).catch((e) => { console.error(e); m.probeError = String(e.message || e); return null; });
  if (!m.duration) await m.probe;
  return m;
}

let adding = 0;
async function addClips(files) {
  if (!files.length) return;
  adding++;
  toast(files.length > 1 ? `${files.length} Dateien werden geladen …` : 'Wird geladen …');
  const first = !S.clips.length;
  const T0 = preview.T;
  const selClip = S.sel && S.sel.type === 'clip' ? selected() : null;
  const items = [];
  const base = { speed: 1, volume: 1, bright: 0, contrast: 0, sat: 0, look: 'none', motion: 'none', fadeIn: false, fadeOut: false, trans: null };
  for (const f of files) {
    if (isImageFile(f)) {
      const m = await loadPhoto(f);
      if (!m) { toast(`„${f.name}“ konnte nicht gelesen werden.`); continue; }
      items.push({ ...base, id: S.nextId++, url: m.url, kind: 'image', start: 0, end: PHOTO_DEFAULT });
      continue;
    }
    const m = await addMedia(f);
    if (!m.duration) { toast(`„${f.name}“ konnte nicht gelesen werden.`); continue; }
    items.push({ ...base, id: S.nextId++, url: m.url, kind: 'video', start: 0, end: m.duration });
    thumbs.request(m.url, m.duration, () => drawStrips(m.url));
    m.probe.then(() => { sizeStage(); refreshCopyHint(); });
  }
  // Wo einfügen? Ausgewählter Clip → dahinter. Abspielkopf mitten im Clip → genau dort (Clip wird geteilt).
  // Abspielkopf auf einer Clip-Grenze → dort. Sonst ans Ende.
  let insertAt = S.clips.length;
  let where = '';
  if (selClip && S.clips.includes(selClip)) insertAt = S.clips.indexOf(selClip) + 1;
  else if (S.clips.length && T0 > 0.05 && T0 < total() - 0.05) {
    const segs = segments();
    const edge = segs.find((s) => s.i > 0 && Math.abs(s.t0 + s.dIn / 2 - T0) < 0.1);
    const inside = segs.find((s) => T0 > s.t0 + 0.1 && T0 < s.t1 - 0.1);
    if (edge) { insertAt = edge.i; where = `bei ${fmt(T0)}`; }
    else if (inside && items.length) { cutClip(inside, T0); insertAt = inside.i + 1; where = `bei ${fmt(T0)} (Clip geteilt)`; }
  }
  S.clips.splice(insertAt, 0, ...items);
  if (where) toast(`Eingefügt ${where}`);
  if (items.length === 1 && isImg(items[0])) {
    S.sel = { type: 'clip', id: items[0].id };
    if (!where) toast('Foto eingefügt. Unter „Dauer“ einstellen, wie lange es zu sehen ist.');
  }
  adding--;
  commit();
  rebuild();
  if (first) { sizeStage(); preview.seek(0); }
  else if (items.length) {
    const seg = segments().find((s) => s.clip === items[0]);
    if (seg) { preview.seek(seg.t0 + seg.dIn / 2 + 0.01); setScroll(preview.T); }
  }
}

async function addSounds(files) {
  if (!files.length) return;
  toast('Ton wird geladen …');
  for (const f of files) {
    const m = await addMedia(f);
    if (!m.duration) { toast(`„${f.name}“ konnte nicht gelesen werden.`); continue; }
    const at = clamp(preview.T, 0, Math.max(0, total() - 0.1));
    const s = { id: S.nextId++, url: m.url, srcStart: 0, srcEnd: m.duration, at, volume: 1, fade: true };
    S.sounds.push(s);
    m.probe.then((info) => {
      if (info && !info.audio) toast(`„${f.name}“ hat keinen Ton.`);
      rebuild();
    });
  }
  commit();
  rebuild();
}

// ---------- Zeitleiste ----------

const scrollEl = $('tlScroll');
const content = $('tlContent');
let lastProgScroll = -1;
let userScrollAt = 0;

const pad = () => scrollEl.clientWidth / 2;
const xOf = (t) => pad() + t * S.pps;

function setScroll(T) {
  const x = Math.round(T * S.pps);
  if (Math.abs(scrollEl.scrollLeft - x) >= 1) { lastProgScroll = x; scrollEl.scrollLeft = x; }
}
function followScroll(T) {
  if (performance.now() - userScrollAt < 250 && !preview.playing) return;
  setScroll(T);
}

scrollEl.addEventListener('scroll', () => {
  if (Math.abs(scrollEl.scrollLeft - lastProgScroll) < 1.5) return;
  lastProgScroll = -1;
  userScrollAt = performance.now();
  // Wischen: Vorschau zeigt sofort das Bild an dieser Stelle (wie bei CapCut)
  preview.scrub(scrollEl.scrollLeft / S.pps);
}, { passive: true });

// Vorschaubilder nur erzeugen, wenn gerade nicht abgespielt oder gewischt wird
thumbs.setBusy(() => preview.playing || preview.scrubbing);

// iPhone: Videos zeigen erst nach einer Berührung Bilder → beim ersten Tippen/Wischen freischalten
const unlockOnTouch = () => { if (S.clips.length || S.sounds.length) preview.unlock(); };
document.addEventListener('touchend', unlockOnTouch, { passive: true });
document.addEventListener('click', unlockOnTouch, { passive: true });

function rebuild() {
  const vtrack = $('vtrack');
  const strack = $('strack');
  const ids = new Set([...S.clips.map((c) => c.id), ...S.sounds.map((s) => s.id)]);
  for (const [id, r] of ui) if (!ids.has(id)) { r.el.remove(); r.row && r.row.remove(); ui.delete(id); }
  for (const c of S.clips) if (!ui.has(c.id)) ui.set(c.id, buildClip(c));
  for (const s of S.sounds) if (!ui.has(s.id)) ui.set(s.id, buildSound(s));
  vtrack.replaceChildren(...S.clips.map((c) => ui.get(c.id).el), ...S.clips.slice(0, -1).map((c) => ui.get(c.id).tb), addClipBtn);
  strack.replaceChildren(...S.sounds.map((s) => ui.get(s.id).row), addSoundRow);
  // Daten der Elemente aktualisieren (nach Rückgängig sind es neue Objekte)
  for (const c of S.clips) { ui.get(c.id).item = c; drawStrip(c); }
  for (const s of S.sounds) ui.get(s.id).item = s;
  $('stageEmpty').hidden = S.clips.length > 0;
  $('exportBtn').disabled = !S.clips.length;
  $('formatBtn').textContent = FORMATS.find((f) => f[0] === S.format)[1];
  preview.prune();
  layout();
  renderSelection();
  renderToolbar();
  sizeStage();
  preview.seek(Math.min(preview.T, total()));
  setScroll(preview.T);
}

const addClipBtn = h('button', { class: 'add-clip', 'aria-label': 'Video hinzufügen', html: icon('plus', 22), onclick: () => $('fileClips').click() });
const addSoundRow = h('div', { class: 'srow' },
  h('button', { class: 'add-sound', html: icon('music', 16) + '<span>Ton hinzufügen</span>', onclick: () => $('fileSounds').click() }));

function buildClip(c) {
  const strip = h('div', { class: 'strip' });
  const lbl = h('span', { class: 'lbl' });
  const badges = h('span', { class: 'badges' });
  const frame = h('div', { class: 'frame' }, strip, lbl, badges);
  const hl = h('div', { class: 'handle l' });
  const hr = h('div', { class: 'handle r' });
  const el = h('div', { class: 'clip' }, frame, hl, hr);
  const tb = h('button', { class: 'trans-btn', 'aria-label': 'Übergang' });
  const r = { el, strip, lbl, badges, tb, item: c, tiles: 0 };
  el.addEventListener('click', (e) => { e.stopPropagation(); select('clip', r.item.id); });
  tb.addEventListener('click', (e) => { e.stopPropagation(); openTransition(r.item); });
  hl.addEventListener('pointerdown', (e) => dragClip(e, r, 'l'));
  hr.addEventListener('pointerdown', (e) => dragClip(e, r, 'r'));
  return r;
}

function buildSound(s) {
  const name = h('span', { class: 'name' });
  const fi = h('span', { class: 'fi' });
  const fo = h('span', { class: 'fo' });
  const hl = h('div', { class: 'handle l' });
  const hr = h('div', { class: 'handle r' });
  const el = h('div', { class: 'sound' }, fi, fo, name, hl, hr);
  const row = h('div', { class: 'srow' }, el);
  const r = { el, row, name, fi, fo, item: s };
  el.addEventListener('click', (e) => { e.stopPropagation(); if (!r.moved) select('sound', r.item.id); r.moved = false; });
  el.addEventListener('pointerdown', (e) => { if (S.sel && S.sel.id === r.item.id && e.target === el) dragSound(e, r, 'm'); });
  hl.addEventListener('pointerdown', (e) => dragSound(e, r, 'l'));
  hr.addEventListener('pointerdown', (e) => dragSound(e, r, 'r'));
  return r;
}

content.addEventListener('click', () => { if (S.sel) { S.sel = null; renderSelection(); renderToolbar(); } });

function layout() {
  const p = pad();
  const T = total();
  const maxEnd = Math.max(T, ...S.sounds.map((s) => s.at + soundLen(s)));
  content.style.width = Math.ceil(p * 2 + maxEnd * S.pps + 64) + 'px';
  renderRuler(p, maxEnd);
  const selId = S.sel && S.sel.type === 'clip' ? S.sel.id : null;
  const segs = segments();
  for (const seg of segs) {
    const r = ui.get(seg.clip.id);
    const c = seg.clip;
    const sp = isImg(c) ? 1 : (c.speed || 1);
    const m = media.get(c.url);
    // Bei Übergängen überlappen Clips; der Block endet in der Mitte des Übergangs.
    const a = seg.t0 + seg.dIn / 2;
    const b = seg.t1 - seg.dOut / 2;
    r.el.style.left = (p + a * S.pps) + 'px';
    r.el.style.width = Math.max(4, (b - a) * S.pps) + 'px';
    if (isImg(c)) {
      r.strip.className = 'strip photo';
      if (m && m.thumb && r.tiles !== -1) { r.strip.style.backgroundImage = `url(${m.thumb})`; r.tiles = -1; }
      r.strip.style.width = '';
      r.strip.style.transform = '';
    } else {
      r.strip.style.width = ((m ? m.duration : c.end) / sp * S.pps) + 'px';
      r.strip.style.transform = `translateX(${-(c.start / sp + seg.dIn / 2) * S.pps}px)`;
    }
    r.lbl.textContent = fmt(seg.len);
    const bd = [];
    if (isImg(c)) bd.push('Foto');
    if (sp !== 1) bd.push(`${sp}×`);
    if (c.volume === 0 && !isImg(c)) bd.push('stumm');
    if (engine.isAdjusted(c)) bd.push('Farbe');
    const look = engine.LOOKS.find((l) => l[0] === c.look);
    if (look && look[0] !== 'none') bd.push(look[1]);
    if (c.motion === 'in' || c.motion === 'out') bd.push('Zoom');
    if (c.fadeIn || c.fadeOut) bd.push('Blende');
    r.badges.replaceChildren(...bd.map((t) => h('span', {}, t)));
    // Übergangs-Knopf am Ende dieses Clips
    if (seg.i < segs.length - 1) {
      const set = hasTrans(c);
      r.tb.style.left = (p + b * S.pps) + 'px';
      r.tb.classList.toggle('set', set);
      r.tb.classList.toggle('hide', selId === c.id || selId === segs[seg.i + 1].clip.id);
      r.tb.innerHTML = icon(set ? 'trans' : 'join', 15);
    }
  }
  addClipBtn.style.left = (p + T * S.pps + 10) + 'px';
  for (const s of S.sounds) {
    const r = ui.get(s.id);
    const m = media.get(s.url);
    r.el.style.left = (p + s.at * S.pps) + 'px';
    r.el.style.width = Math.max(6, soundLen(s) * S.pps) + 'px';
    r.name.textContent = m ? m.file.name.replace(/\.[^.]+$/, '') : 'Ton';
    r.fi.hidden = r.fo.hidden = !s.fade;
    r.el.classList.toggle('off', s.at >= T || !!(m && m.info && !m.info.audio));
  }
  addSoundRow.firstChild.style.left = (p + Math.min(preview.T, T) * S.pps) + 'px';
}

function renderRuler(p, maxEnd) {
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find((s) => s * S.pps >= 58) || 300;
  const out = [];
  for (let t = 0; t <= maxEnd + step; t += step) {
    out.push(h('span', { class: 'tick', style: `left:${p + t * S.pps}px` }, fmtShort(t, step)));
    if (step * S.pps >= 110) out.push(h('span', { class: 'dot', style: `left:${p + (t + step / 2) * S.pps}px` }));
  }
  $('ruler').replaceChildren(...out);
}

function drawStrip(c) {
  const r = ui.get(c.id);
  if (isImg(c)) return;
  const th = thumbs.get(c.url);
  if (!r || !th) return;
  const n = th.frames.filter(Boolean).length;
  if (n === r.tiles) return;
  r.tiles = n;
  const tiles = [];
  th.frames.forEach((src, i) => {
    if (!src) return;
    const a = (i * th.interval) / th.duration;
    const w = th.interval / th.duration;
    tiles.push(h('div', { class: 'tile', style: `left:${a * 100}%;width:${Math.min(w, 1 - a) * 100}%;background-image:url(${src})` }));
  });
  r.strip.replaceChildren(...tiles);
}
function drawStrips(url) {
  for (const c of S.clips) if (c.url === url) drawStrip(c);
}

// ---------- Ziehen ----------

function dragClip(e, r, side) {
  e.preventDefault(); e.stopPropagation();
  const c = r.item;
  const m = media.get(c.url);
  const el = e.currentTarget;
  el.setPointerCapture(e.pointerId);
  preview.pause();
  const x0 = e.clientX;
  const o = { start: c.start, end: c.end };
  const sp = isImg(c) ? 1 : (c.speed || 1);
  const minLen = 0.1 * sp;
  const move = (ev) => {
    const dt = ((ev.clientX - x0) / S.pps) * sp;
    if (isImg(c)) {
      // Foto: beide Griffe ändern nur die Anzeigedauer
      c.start = 0;
      c.end = clamp(side === 'l' ? o.end - dt : o.end + dt, 0.3, PHOTO_MAX);
    } else if (side === 'l') {
      c.start = clamp(o.start + dt, 0, c.end - minLen);
      preview.showSource(c, c.start);
    } else {
      c.end = clamp(o.end + dt, c.start + minLen, m.duration);
      preview.showSource(c, c.end - 0.04);
    }
    layout();
    updateTime();
  };
  const up = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    commit();
    const seg = segments().find((s) => s.clip === c);
    if (seg) preview.seek(side === 'l' ? seg.t0 : Math.max(seg.t0, seg.t1 - 0.04));
    setScroll(preview.T);
    refreshCopyHint();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

function dragSound(e, r, kind) {
  e.preventDefault(); e.stopPropagation();
  const s = r.item;
  const m = media.get(s.url);
  const el = e.currentTarget;
  el.setPointerCapture(e.pointerId);
  preview.pause();
  const x0 = e.clientX;
  const o = { at: s.at, srcStart: s.srcStart, srcEnd: s.srcEnd };
  r.moved = false;
  const move = (ev) => {
    const dt = (ev.clientX - x0) / S.pps;
    if (Math.abs(ev.clientX - x0) > 4) r.moved = true;
    if (kind === 'm') {
      s.at = clamp(o.at + dt, 0, Math.max(0, total() - 0.1));
    } else if (kind === 'l') {
      let d = clamp(dt, -o.srcStart, o.srcEnd - 0.1 - o.srcStart);
      if (o.at + d < 0) d = -o.at;
      s.srcStart = o.srcStart + d;
      s.at = o.at + d;
    } else {
      s.srcEnd = clamp(o.srcEnd + dt, s.srcStart + 0.1, m.duration);
    }
    layout();
  };
  const up = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    commit();
    preview.seek(preview.T);
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

// Zoom: Zwei-Finger-Geste und Knöpfe
function zoomTo(pps) {
  const T = preview.T;
  S.pps = clamp(pps, 6, 420);
  layout();
  setScroll(T);
}
let pinch = null;
const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
scrollEl.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2) pinch = { d: dist(e.touches), pps: S.pps };
}, { passive: true });
scrollEl.addEventListener('touchmove', (e) => {
  if (pinch && e.touches.length === 2) {
    e.preventDefault();
    zoomTo(pinch.pps * (dist(e.touches) / pinch.d));
  }
}, { passive: false });
scrollEl.addEventListener('touchend', (e) => { if (e.touches.length < 2) pinch = null; });
scrollEl.addEventListener('wheel', (e) => {
  if (e.ctrlKey) { e.preventDefault(); zoomTo(S.pps * (e.deltaY < 0 ? 1.12 : 1 / 1.12)); }
}, { passive: false });
document.addEventListener('gesturestart', (e) => e.preventDefault());

// ---------- Auswahl und Werkzeuge ----------

function select(type, id) {
  if (S.sel && S.sel.type === type && S.sel.id === id) return;
  S.sel = { type, id };
  renderSelection();
  renderToolbar();
}
function deselect() { S.sel = null; renderSelection(); renderToolbar(); }

function renderSelection() {
  for (const [id, r] of ui) r.el.classList.toggle('sel', !!S.sel && S.sel.id === id);
  const selId = S.sel && S.sel.type === 'clip' ? S.sel.id : null;
  S.clips.forEach((c, i) => {
    const r = ui.get(c.id);
    if (r && r.tb) r.tb.classList.toggle('hide', selId === c.id || (!!S.clips[i + 1] && selId === S.clips[i + 1].id));
  });
}

function tool(name, label, fn, opts = {}) {
  return h('button', { class: 'tool' + (opts.on ? ' on' : '') + (opts.back ? ' back' : ''), disabled: opts.disabled, onclick: fn, html: icon(name, 22) + (label ? `<span>${label}</span>` : '') });
}

function renderToolbar() {
  const it = selected();
  const tb = $('toolbar');
  let tools;
  if (!it) {
    tools = [
      tool('media', 'Video/Foto', () => $('fileClips').click()),
      tool('music', 'Ton', () => $('fileSounds').click()),
      tool('split', 'Teilen', () => splitAt(preview.T), { disabled: !S.clips.length }),
      tool('format', 'Format', openFormat),
      tool('export', 'Export', openExport, { disabled: !S.clips.length }),
    ];
  } else if (S.sel.type === 'clip') {
    const i = S.clips.indexOf(it);
    const last = i === S.clips.length - 1;
    tools = [
      tool('back', '', deselect, { back: true }),
      tool('split', 'Teilen', () => splitAt(preview.T)),
      isImg(it) ? tool('clock', 'Dauer', () => openDuration(it)) : null,
      tool('trans', 'Übergang', () => openTransition(last ? S.clips[i - 1] : it), { disabled: S.clips.length < 2, on: hasTrans(it) }),
      tool('filter', 'Filter', () => openFilter(it), { on: it.look && it.look !== 'none' }),
      tool('effect', 'Effekte', () => openEffects(it), { on: (it.motion && it.motion !== 'none') || it.fadeIn || it.fadeOut }),
      tool('adjust', 'Anpassen', () => openAdjust(it)),
      isImg(it) ? null : tool(it.volume === 0 ? 'mute' : 'volume', 'Lautstärke', () => openVolume(it)),
      isImg(it) ? null : tool('speed', 'Tempo', () => openSpeed(it)),
      tool('moveL', 'Nach vorne', () => moveClip(it, -1), { disabled: i === 0 }),
      tool('moveR', 'Nach hinten', () => moveClip(it, 1), { disabled: last }),
      tool('copy', 'Duplizieren', () => duplicate(it)),
      tool('trash', 'Löschen', () => removeSel()),
    ].filter(Boolean);
  } else {
    tools = [
      tool('back', '', deselect, { back: true }),
      tool('split', 'Teilen', () => splitAt(preview.T)),
      tool(it.volume === 0 ? 'mute' : 'volume', 'Lautstärke', () => openVolume(it)),
      tool('fade', 'Ein-/Ausbl.', () => { it.fade = !it.fade; commit(); layout(); renderToolbar(); toast(it.fade ? 'Sanftes Ein- und Ausblenden an' : 'Ein- und Ausblenden aus'); }, { on: it.fade }),
      tool('copy', 'Duplizieren', () => duplicate(it)),
      tool('trash', 'Löschen', () => removeSel()),
    ];
  }
  tb.replaceChildren(...tools);
}

function splitAt(T) {
  preview.pause();
  const it = selected();
  if (it && S.sel.type === 'sound') {
    const s = it;
    if (T <= s.at + 0.1 || T >= s.at + soundLen(s) - 0.1) { toast('Abspielkopf auf die Stelle im Ton stellen, an der geteilt werden soll.'); return; }
    const cut = s.srcStart + (T - s.at);
    const n = { ...s, id: S.nextId++, srcStart: cut, at: T };
    s.srcEnd = cut;
    S.sounds.splice(S.sounds.indexOf(s) + 1, 0, n);
    commit(); rebuild();
    return;
  }
  const seg = segments().find((x) => T > x.t0 + 0.05 && T < x.t1 - 0.05);
  if (!seg) { toast('Abspielkopf mitten in einen Clip stellen, dann „Teilen“.'); return; }
  const n = cutClip(seg, T);
  S.sel = { type: 'clip', id: n.id };
  commit(); rebuild();
  preview.seek(T);
}

// Teilt den Clip eines Segments bei T, gibt den hinteren Teil zurück (ohne commit)
function cutClip(seg, T) {
  const c = seg.clip;
  let n;
  if (isImg(c)) {
    const local = T - seg.t0;
    n = { ...c, id: S.nextId++, start: 0, end: seg.len - local };
    c.end = local;
  } else {
    const cut = c.start + (T - seg.t0) * (c.speed || 1);
    n = { ...c, id: S.nextId++, start: cut };
    c.end = cut;
  }
  // Übergang und Ausblenden gehören zum hinteren Teil, Einblenden zum vorderen
  n.trans = c.trans ? { ...c.trans } : null;
  c.trans = null;
  n.fadeIn = false;
  c.fadeOut = false;
  S.clips.splice(S.clips.indexOf(c) + 1, 0, n);
  return n;
}

function moveClip(c, dir) {
  const i = S.clips.indexOf(c);
  const j = i + dir;
  if (j < 0 || j >= S.clips.length) return;
  [S.clips[i], S.clips[j]] = [S.clips[j], S.clips[i]];
  commit(); rebuild();
  const seg = segments().find((s) => s.clip === c);
  if (seg) { preview.seek(seg.t0); setScroll(seg.t0); }
}

function duplicate(it) {
  if (S.sel.type === 'clip') {
    const n = { ...it, id: S.nextId++, trans: it.trans ? { ...it.trans } : null };
    S.clips.splice(S.clips.indexOf(it) + 1, 0, n);
    S.sel = { type: 'clip', id: n.id };
  } else {
    const n = { ...it, id: S.nextId++, at: Math.min(it.at + soundLen(it), Math.max(0, total() - 0.1)) };
    S.sounds.splice(S.sounds.indexOf(it) + 1, 0, n);
    S.sel = { type: 'sound', id: n.id };
  }
  commit(); rebuild();
}

function removeSel() {
  const it = selected();
  if (!it) return;
  preview.pause();
  if (S.sel.type === 'clip') S.clips = S.clips.filter((x) => x !== it);
  else S.sounds = S.sounds.filter((x) => x !== it);
  S.sel = null;
  commit(); rebuild();
  toast('Gelöscht – mit ↶ rückgängig machen');
}

// ---------- Bottom-Sheets ----------

let sheetOnClose = null;
function openSheet(title, build, onClose) {
  preview.pause();
  $('sheetTitle').textContent = title;
  const body = $('sheetBody');
  body.replaceChildren();
  build(body);
  sheetOnClose = onClose || null;
  $('sheet').classList.add('open');
  $('sheet').setAttribute('aria-hidden', 'false');
  $('sheetBg').hidden = false;
}
function closeSheet() {
  if (exporting) { toast('Export läuft noch …'); return; }
  $('sheet').classList.remove('open');
  $('sheet').setAttribute('aria-hidden', 'true');
  $('sheetBg').hidden = true;
  const f = sheetOnClose; sheetOnClose = null;
  if (f) f();
  commit();
  layout(); renderToolbar(); refreshCopyHint();
}

function slider(label, { min, max, step, get, set, show }) {
  const val = h('b');
  const input = h('input', { type: 'range', min, max, step });
  input.value = get();
  const upd = () => { val.textContent = show(get()); };
  input.addEventListener('input', () => { set(Number(input.value)); upd(); });
  input.addEventListener('change', () => commit());
  upd();
  const wrap = h('div', { class: 'slider' }, h('div', { class: 'top' }, h('span', {}, label), val), input);
  wrap.sync = () => { input.value = get(); upd(); };
  return wrap;
}

function openVolume(it) {
  const isClip = S.sel && S.sel.type === 'clip';
  openSheet(isClip ? 'Lautstärke (Originalton)' : 'Lautstärke', (b) => {
    let before = it.volume || 1;
    const sl = slider('Lautstärke', {
      min: 0, max: 200, step: 5,
      get: () => Math.round(it.volume * 100),
      set: (v) => { it.volume = v / 100; preview.refresh(); },
      show: (v) => (v === 0 ? 'stumm' : v + ' %'),
    });
    const mute = h('button', { class: 'btn', onclick: () => {
      if (it.volume > 0) { before = it.volume; it.volume = 0; } else it.volume = before || 1;
      sl.sync(); preview.refresh(); commit();
    } }, 'Stumm an/aus');
    b.append(sl, h('div', { class: 'row' }, mute));
    if (isClip) b.append(h('p', { class: 'muted' }, 'Gilt für den Ton dieses Clips. Über 100 % wird lauter.'));
  });
}

function openSpeed(c) {
  openSheet('Tempo', (b) => {
    const chips = h('div', { class: 'chips' });
    const render = () => chips.replaceChildren(...SPEEDS.map((sp) => h('button', {
      class: 'chip' + (sp === c.speed ? ' on' : ''),
      onclick: () => {
        const T = preview.T;
        c.speed = sp;
        render(); layout(); updateTime(); preview.refresh(); commit();
        preview.seek(Math.min(T, total()));
      },
    }, `${sp}×`)));
    render();
    b.append(chips, h('p', { class: 'muted' }, 'Unter 1× = Zeitlupe, über 1× = Zeitraffer. Der Ton wird mit angepasst. Für den Export wird dann neu berechnet.'));
  });
}

function openAdjust(c) {
  openSheet('Anpassen', (b) => {
    const mk = (label, key) => slider(label, {
      min: -100, max: 100, step: 1,
      get: () => Math.round((c[key] || 0) * 100),
      set: (v) => { c[key] = v / 100; preview.refresh(); },
      show: (v) => (v > 0 ? '+' : '') + v,
    });
    const s1 = mk('Helligkeit', 'bright');
    const s2 = mk('Kontrast', 'contrast');
    const s3 = mk('Sättigung', 'sat');
    const reset = h('button', { class: 'btn', onclick: () => {
      c.bright = c.contrast = c.sat = 0; s1.sync(); s2.sync(); s3.sync(); preview.refresh(); commit();
    } }, 'Zurücksetzen');
    const all = h('button', { class: 'btn', onclick: () => {
      for (const x of S.clips) { x.bright = c.bright; x.contrast = c.contrast; x.sat = c.sat; }
      preview.refresh(); commit(); layout(); toast('Auf alle Clips angewendet');
    } }, 'Auf alle Clips');
    b.append(s1, s2, s3, h('div', { class: 'row' }, reset, all),
      h('p', { class: 'muted' }, 'Die Vorschau ist eine Annäherung. Für den Export wird dann neu berechnet.'));
  });
}

// Kleines Vorschaubild eines Clips (für Filter-Auswahl)
function clipThumb(c) {
  const m = media.get(c.url);
  if (m && m.thumb) return m.thumb;
  const th = thumbs.get(c.url);
  if (!th) return '';
  const i = Math.min(th.frames.length - 1, Math.max(0, Math.round(((c.start + c.end) / 2) / th.interval)));
  return th.frames[i] || th.frames.find(Boolean) || '';
}

// Übergang nach Clip c (zum nächsten Clip)
function openTransition(c) {
  if (!c) return;
  const i = S.clips.indexOf(c);
  if (i < 0 || i >= S.clips.length - 1) return;
  const showAround = () => {
    const seg = segments()[i];
    const d = seg.dOut;
    const mid = seg.t1 - d / 2;
    preview.loop = false;
    preview.T = Math.max(0, mid - d / 2 - 0.8);
    preview.play({ a: preview.T, b: Math.min(total(), mid + d / 2 + 0.8) });
  };
  openSheet(`Übergang (Clip ${i + 1} → ${i + 2})`, (b) => {
    const chips = h('div', { class: 'chips' });
    const cur = () => (c.trans && c.trans.type) || 'none';
    const dur = () => (c.trans && c.trans.dur) || 0.5;
    const sl = slider('Dauer', {
      min: 0.2, max: 2, step: 0.1,
      get: dur,
      set: (v) => { c.trans = { type: cur() === 'none' ? 'fade' : cur(), dur: v }; render(); layout(); updateTime(); },
      show: (v) => v.toFixed(1).replace('.', ',') + ' s',
    });
    const render = () => chips.replaceChildren(...engine.TRANSITIONS.map(([k, l]) => h('button', {
      class: 'chip' + (cur() === k ? ' on' : ''),
      onclick: () => {
        c.trans = k === 'none' ? null : { type: k, dur: dur() };
        render(); layout(); updateTime(); commit(); refreshCopyHint();
        if (k !== 'none') showAround(); else preview.refresh();
      },
    }, l)));
    render();
    sl.querySelector('input').addEventListener('change', () => { if (cur() !== 'none') showAround(); });
    const all = h('button', { class: 'btn', onclick: () => {
      for (let j = 0; j < S.clips.length - 1; j++) S.clips[j].trans = c.trans ? { ...c.trans } : null;
      commit(); layout(); updateTime(); toast(c.trans ? 'Übergang zwischen allen Clips gesetzt' : 'Alle Übergänge entfernt');
    } }, 'Auf alle anwenden');
    b.append(chips, sl, h('div', { class: 'row' }, all),
      h('p', { class: 'muted' }, 'Bei einem Übergang überlappen sich die beiden Clips kurz, das Video wird dadurch etwas kürzer.'));
  });
}

function openFilter(c) {
  openSheet('Filter', (b) => {
    const chips = h('div', { class: 'chips' });
    const src = clipThumb(c);
    const render = () => chips.replaceChildren(...engine.LOOKS.map(([k, l, , css]) => h('button', {
      class: 'chip big' + ((c.look || 'none') === k ? ' on' : ''),
      onclick: () => { c.look = k; render(); preview.refresh(); commit(); layout(); refreshCopyHint(); },
    }, h('span', { class: 'sw', style: `${src ? `background-image:url(${src});` : ''}filter:${css || 'none'}` }), l)));
    render();
    const all = h('button', { class: 'btn', onclick: () => {
      for (const x of S.clips) x.look = c.look;
      preview.refresh(); commit(); layout(); toast('Filter auf alle Clips angewendet');
    } }, 'Auf alle Clips');
    b.append(chips, h('div', { class: 'row' }, all),
      h('p', { class: 'muted' }, 'Die Vorschau ist eine Annäherung an das fertige Video.'));
  });
}

function openEffects(c) {
  openSheet('Effekte', (b) => {
    const mot = h('div', { class: 'chips' });
    const fades = h('div', { class: 'chips' });
    const seg = () => segments().find((s) => s.clip === c);
    const play = () => { const s = seg(); if (!s) return; preview.loop = false; preview.T = s.t0; preview.play({ a: s.t0, b: s.t1 }); };
    const render = () => {
      mot.replaceChildren(...[['none', 'Keine'], ['in', 'Zoom rein'], ['out', 'Zoom raus']].map(([k, l]) => h('button', {
        class: 'chip' + ((c.motion || 'none') === k ? ' on' : ''),
        onclick: () => { c.motion = k; render(); commit(); layout(); refreshCopyHint(); if (k !== 'none') play(); else preview.refresh(); },
      }, l)));
      fades.replaceChildren(
        h('button', { class: 'chip' + (c.fadeIn ? ' on' : ''), onclick: () => { c.fadeIn = !c.fadeIn; render(); commit(); layout(); refreshCopyHint(); if (c.fadeIn) play(); else preview.refresh(); } }, 'Einblenden (aus Schwarz)'),
        h('button', { class: 'chip' + (c.fadeOut ? ' on' : ''), onclick: () => { c.fadeOut = !c.fadeOut; render(); commit(); layout(); refreshCopyHint(); if (c.fadeOut) play(); else preview.refresh(); } }, 'Ausblenden (zu Schwarz)'),
      );
    };
    render();
    b.append(h('p', { class: 'muted' }, 'Bewegung (langsamer Zoom, gut für Fotos):'), mot,
      h('p', { class: 'muted' }, 'Blende am Anfang bzw. Ende dieses Clips (gilt nur, wo kein Übergang ist):'), fades);
  });
}

function openDuration(c) {
  openSheet('Foto-Dauer', (b) => {
    const chips = h('div', { class: 'chips' });
    const setLen = (v) => { c.start = 0; c.end = clamp(v, 0.3, PHOTO_MAX); layout(); updateTime(); preview.refresh(); };
    const sl = slider('Dauer', {
      min: 0.5, max: 30, step: 0.1,
      get: () => Math.min(30, c.end - c.start),
      set: (v) => { setLen(v); render(); },
      show: () => fmtDur(c.end - c.start),
    });
    const render = () => chips.replaceChildren(...[1, 2, 3, 5, 8, 10, 15].map((s) => h('button', {
      class: 'chip' + (Math.abs(c.end - c.start - s) < 0.05 ? ' on' : ''),
      onclick: () => { setLen(s); sl.sync(); render(); commit(); },
    }, `${s} s`)));
    render();
    const toSound = h('button', { class: 'btn accent', onclick: () => {
      const seg = segments().find((s) => s.clip === c);
      const soundEnd = Math.max(0, ...S.sounds.map((s) => s.at + soundLen(s)));
      if (!S.sounds.length || !seg) { toast('Zuerst einen Ton (z. B. Musik) hinzufügen.'); return; }
      const want = seg.len + (soundEnd - total());
      if (want < 0.3) { toast('Der Ton endet schon vor diesem Foto.'); return; }
      setLen(want); sl.sync(); render(); commit();
      toast(`Foto läuft jetzt ${fmtDur(want)}, bis der Ton endet`);
    } }, 'So lang wie der Ton');
    b.append(chips, sl, h('div', { class: 'row' }, toSound),
      h('p', { class: 'muted' }, '„So lang wie der Ton“ verlängert das Foto, bis die Musik zu Ende ist. Länger als 30 s geht auch, indem du den Griff in der Zeitleiste ziehst.'));
  });
}

function fmtDur(s) {
  return s < 60 ? `${s.toFixed(1).replace('.', ',')} s` : fmt(s);
}

function openFormat() {
  openSheet('Format', (b) => {
    const chips = h('div', { class: 'chips' });
    const fits = h('div', { class: 'chips' });
    const render = () => {
      chips.replaceChildren(...FORMATS.map(([k, l]) => h('button', {
        class: 'chip' + (S.format === k ? ' on' : ''),
        onclick: () => { S.format = k; render(); sizeStage(); $('formatBtn').textContent = l; preview.refresh(); commit(); },
      }, l)));
      fits.replaceChildren(
        h('button', { class: 'chip' + (S.fit === 'cover' ? ' on' : ''), onclick: () => { S.fit = 'cover'; render(); preview.refresh(); commit(); } }, 'Füllen (zuschneiden)'),
        h('button', { class: 'chip' + (S.fit === 'contain' ? ' on' : ''), onclick: () => { S.fit = 'contain'; render(); preview.refresh(); commit(); } }, 'Einpassen (Ränder)'),
      );
    };
    render();
    b.append(h('p', { class: 'muted' }, 'Seitenverhältnis des fertigen Videos. 9:16 für TikTok, Reels und Storys.'), chips,
      h('p', { class: 'muted' }, 'Wenn ein Video nicht genau ins Format passt:'), fits);
  });
}

// ---------- Export ----------

let exporting = false;
let resultUrl = null;
let wakeLock = null;

function projectForEngine() {
  return {
    format: S.format,
    fit: S.fit,
    clips: S.clips.map((c) => {
      const m = media.get(c.url);
      return {
        kind: c.kind, file: m.file, info: m.info, start: c.start, end: c.end, volume: c.volume, speed: c.speed,
        bright: c.bright, contrast: c.contrast, sat: c.sat, look: c.look, motion: c.motion,
        fadeIn: c.fadeIn, fadeOut: c.fadeOut, trans: c.trans ? { ...c.trans } : null,
      };
    }),
    sounds: S.sounds.map((s) => {
      const m = media.get(s.url);
      return { file: m.file, info: m.info, srcStart: s.srcStart, srcEnd: s.srcEnd, at: s.at, volume: s.volume, fade: s.fade };
    }).filter((s) => s.info && s.info.audio),
  };
}

let exportEls = null;
function refreshCopyHint() {
  if (!exportEls || exporting) return;
  const pending = S.clips.some((c) => !media.get(c.url).info);
  const { copyOpt, copyRadio, encRadio, copyWhy, resRow } = exportEls;
  if (pending) { copyWhy.textContent = 'Videos werden noch analysiert …'; copyWhy.hidden = false; return; }
  const comp = engine.canCopy(projectForEngine());
  copyRadio.disabled = !comp.ok;
  copyOpt.classList.toggle('disabled', !comp.ok);
  copyWhy.hidden = comp.ok;
  copyWhy.textContent = comp.ok ? '' : comp.reason;
  if (!comp.ok) encRadio.checked = true;
  resRow.hidden = !encRadio.checked;
}

function openExport() {
  if (!S.clips.length) return;
  openSheet('Exportieren', (b) => {
    const copyRadio = h('input', { type: 'radio', name: 'mode', value: 'copy', checked: true });
    const encRadio = h('input', { type: 'radio', name: 'mode', value: 'encode' });
    const copyWhy = h('p', { class: 'warn', hidden: true });
    const copyOpt = h('label', { class: 'opt' }, copyRadio, h('span', {}, h('b', {}, 'Original-Qualität'), ' – kein Qualitätsverlust, sehr schnell. Ein Schnitt-Anfang springt auf das nächste Schlüsselbild davor (meist unter 1 s).'));
    const encOpt = h('label', { class: 'opt' }, encRadio, h('span', {}, h('b', {}, 'Neu berechnen'), ' – auf das Bild genau, mit Tempo, Farbe und Format. Dauert am Handy deutlich länger.'));
    const res = h('select', {},
      h('option', { value: '1080' }, '1080p (empfohlen)'),
      h('option', { value: '720' }, '720p (am schnellsten)'),
      h('option', { value: 'original' }, 'Original (z. B. 4K, sehr langsam)'));
    const resRow = h('div', { class: 'row', hidden: true }, h('span', { class: 'muted' }, 'Auflösung'), res);
    const go = h('button', { class: 'btn accent wide' }, 'Video erstellen');
    const pStep = h('span', {}, '…');
    const pPct = h('span');
    const pBar = h('div');
    const bar = h('div', { class: 'bar' }, pBar);
    const cancel = h('button', { class: 'btn' }, 'Abbrechen');
    const prog = h('div', { class: 'progress', hidden: true }, h('div', { class: 'p-text' }, pStep, pPct), bar,
      h('p', { class: 'muted' }, 'Bildschirm nicht sperren und App offen lassen.'), cancel);
    const result = h('div', { class: 'result', hidden: true });
    const logPre = h('pre');
    const log = h('details', { class: 'log' }, h('summary', {}, 'Details (Log)'), logPre);
    log.addEventListener('toggle', () => { logPre.textContent = engine.getLog(); });
    [copyRadio, encRadio].forEach((r) => r.addEventListener('change', () => { resRow.hidden = !encRadio.checked; }));
    b.append(copyOpt, copyWhy, encOpt, resRow, go, prog, result, log);
    exportEls = { copyOpt, copyRadio, encRadio, copyWhy, resRow };
    refreshCopyHint();

    const setP = (text, frac) => {
      pStep.textContent = text;
      if (frac == null) { bar.classList.add('indet'); pPct.textContent = ''; }
      else { bar.classList.remove('indet'); pBar.style.width = Math.round(frac * 100) + '%'; pPct.textContent = Math.round(frac * 100) + ' %'; }
    };
    cancel.addEventListener('click', () => engine.unload());
    go.addEventListener('click', async () => {
      if (exporting) return;
      exporting = true;
      go.disabled = true; prog.hidden = false; result.hidden = true;
      setP('Vorbereiten …', null);
      try { wakeLock = await navigator.wakeLock?.request('screen'); } catch (_) {}
      try {
        await Promise.all(S.clips.map((c) => media.get(c.url).probe));
        await Promise.all(S.sounds.map((s) => media.get(s.url).probe));
        const bad = S.clips.find((c) => !media.get(c.url).info);
        if (bad) throw new Error(`„${media.get(bad.url).file.name}“ konnte nicht gelesen werden.`);
        const r = await engine.exportVideo(projectForEngine(), {
          mode: copyRadio.checked && !copyRadio.disabled ? 'copy' : 'encode',
          resolution: res.value,
          onStep: setP,
        });
        showResult(result, r);
        prog.hidden = true;
      } catch (e) {
        console.error(e);
        const msg = String((e && e.message) || e);
        setP(/terminat|abort/i.test(msg) ? 'Abgebrochen.' : 'Fehler: ' + msg.split('\n')[0], 0);
        if (!/terminat|abort/i.test(msg)) { log.open = true; logPre.textContent = engine.getLog(); }
      } finally {
        engine.unload();
        exporting = false;
        go.disabled = false;
        try { await wakeLock?.release(); } catch (_) {}
        wakeLock = null;
      }
    });
  }, () => { exportEls = null; });
}

function showResult(box, r) {
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = URL.createObjectURL(r.blob);
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const name = `Schnitt_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.mp4`;
  const file = new File([r.blob], name, { type: 'video/mp4' });
  const share = h('button', { class: 'btn accent', onclick: async () => {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file] }); } catch (_) {} }
    else dl.click();
  } }, 'Teilen / In Fotos sichern');
  const dl = h('a', { class: 'btn', href: resultUrl, download: name }, 'Herunterladen');
  box.replaceChildren(...[
    h('video', { src: resultUrl, controls: true, playsinline: true }),
    h('p', { class: 'muted' }, `${fmt(r.duration)} · ${(r.blob.size / 1048576).toFixed(1)} MB`),
    r.notes.length ? h('ul', { class: 'notes' }, ...r.notes.map((n) => h('li', {}, n))) : null,
    h('div', { class: 'row' }, share, dl),
  ].filter(Boolean));
  box.hidden = false;
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ---------- Verdrahtung ----------

$('playBtn').innerHTML = icon('play', 22);
$('undoBtn').innerHTML = icon('undo', 20);
$('redoBtn').innerHTML = icon('redo', 20);
$('loopBtn').innerHTML = icon('loop', 20);
$('zoomIn').innerHTML = icon('zoomIn', 18);
$('zoomOut').innerHTML = icon('zoomOut', 18);
$('sheetClose').innerHTML = icon('check', 22);
document.querySelectorAll('[data-icon]').forEach((el) => { el.outerHTML = icon(el.dataset.icon, 20); });

function togglePlay() {
  if (!S.clips.length) return;
  if (preview.playing) { preview.pause(); return; }
  preview.loop = S.loop;
  preview.play(selRange());
}
$('playBtn').addEventListener('click', togglePlay);
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('loopBtn').addEventListener('click', () => {
  S.loop = !S.loop;
  preview.loop = S.loop;
  $('loopBtn').classList.toggle('on', S.loop);
  toast(S.loop ? 'Schleife an: wiederholt den ausgewählten Clip bzw. das ganze Video' : 'Schleife aus');
});
$('zoomIn').addEventListener('click', () => zoomTo(S.pps * 1.5));
$('zoomOut').addEventListener('click', () => zoomTo(S.pps / 1.5));
$('formatBtn').addEventListener('click', openFormat);
$('exportBtn').addEventListener('click', openExport);
$('emptyAdd').addEventListener('click', () => $('fileClips').click());
$('sheetClose').addEventListener('click', closeSheet);
$('sheetBg').addEventListener('click', closeSheet);
$('fileClips').addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; addClips(f); });
$('fileSounds').addEventListener('change', (e) => { const f = [...e.target.files]; e.target.value = ''; addSounds(f); });

document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { if (S.sel) { e.preventDefault(); removeSel(); } }
  else if (e.key.toLowerCase() === 's' && !e.ctrlKey && !e.metaKey) splitAt(preview.T);
  else if (e.key === 'Escape') { if ($('sheet').classList.contains('open')) closeSheet(); else deselect(); }
  else if (e.key === 'ArrowLeft') { preview.pause(); preview.seek(preview.T - (e.shiftKey ? 1 : 1 / 30)); setScroll(preview.T); }
  else if (e.key === 'ArrowRight') { preview.pause(); preview.seek(preview.T + (e.shiftKey ? 1 : 1 / 30)); setScroll(preview.T); }
});

window.addEventListener('resize', () => { sizeStage(); layout(); setScroll(preview.T); });
window.addEventListener('beforeunload', (e) => {
  if (S.clips.length || exporting) { e.preventDefault(); e.returnValue = ''; }
});

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

updateHistBtns();
rebuild();

// Zugriff für Tests
window.__schnitt = { S, media, preview, engine, addClips, addSounds, splitAt, select, undo, redo, segments, total, openExport, zoomTo };
