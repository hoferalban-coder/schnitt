// app.js – Oberfläche der Schnitt-App
import * as engine from './engine.js';

const $ = (id) => document.getElementById(id);
const state = { clips: [], sounds: [], nextId: 1, exporting: false, resultUrl: null };

// ---------- kleine Helfer ----------

const fmt = (s) => {
  if (!isFinite(s) || s < 0) return '–';
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r.toFixed(1).padStart(4, '0')}`;
};
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const isVideoFile = (f) => (f.type || '').startsWith('video') || /\.(mov|mp4|m4v|3gp|webm)$/i.test(f.name);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) el.append(c.nodeType ? c : document.createTextNode(c));
  return el;
}

function totalDuration() {
  return state.clips.reduce((a, c) => a + Math.max(0, c.end - c.start), 0);
}

function urlInUse(url) {
  return state.clips.some((c) => c.url === url) || state.sounds.some((s) => s.url === url);
}

// ---------- Log ----------

const logLines = [];
let logTimer = null;
engine.on('log', (line) => {
  logLines.push(line);
  if (logLines.length > 400) logLines.shift();
  if (!logTimer) logTimer = setTimeout(() => { logTimer = null; $('log').textContent = logLines.join('\n'); }, 400);
});
engine.on('status', (t) => { $('engine').textContent = 'Engine: ' + t; });

// ---------- Zeit-Feld (Wert + Feinjustierung + Schieberegler) ----------

function timeField(label, { get, set, max, preview }) {
  const val = h('b');
  const range = h('input', { type: 'range', min: 0, step: 0.01 });
  const nudge = (d) => { set(get() + d); update(); preview && preview(get()); changed(); };
  const el = h('div', { class: 'field' },
    h('div', { class: 'field-top' },
      h('span', {}, label, ' ', val),
      h('span', { class: 'field-btns' },
        h('button', { class: 'icon-btn', title: '−0,1 s', onclick: () => nudge(-0.1) }, '◀'),
        h('button', { class: 'icon-btn', title: '+0,1 s', onclick: () => nudge(0.1) }, '▶'),
      ),
    ),
    range,
  );
  range.addEventListener('input', () => { set(Number(range.value)); val.textContent = fmt(get()); preview && preview(get()); });
  range.addEventListener('change', () => { update(); changed(); });
  function update() {
    const m = Math.max(0.01, max());
    range.max = m;
    range.value = clamp(get(), 0, m);
    val.textContent = fmt(get());
  }
  update();
  return { el, update };
}

function volumeField(label, { get, set }) {
  const val = h('b');
  const range = h('input', { type: 'range', min: 0, max: 200, step: 5 });
  let before = 100;
  const mute = h('button', { class: 'icon-btn', title: 'Stumm', onclick: () => {
    if (get() > 0) { before = Math.round(get() * 100); set(0); } else set(before / 100);
    update(); changed();
  } }, '🔇');
  const el = h('div', { class: 'field' },
    h('div', { class: 'field-top' }, h('span', {}, label, ' ', val), mute),
    range,
  );
  range.addEventListener('input', () => { set(Number(range.value) / 100); val.textContent = Math.round(get() * 100) + ' %'; });
  range.addEventListener('change', changed);
  function update() {
    range.value = Math.round(get() * 100);
    val.textContent = get() === 0 ? 'stumm' : Math.round(get() * 100) + ' %';
  }
  update();
  return { el, update };
}

// ---------- Clips ----------

function addClips(files, insertAfter = null) {
  for (const file of files) {
    const c = {
      id: state.nextId++, file, url: URL.createObjectURL(file), info: null,
      duration: 0, start: 0, end: 0, volume: 1,
    };
    buildClipCard(c);
    state.clips.push(c);
    c.probe = probeItem(c);
  }
  changed(true);
}

async function probeItem(item) {
  try {
    const info = await engine.probe(item.file);
    item.info = info;
    if (info.duration > 0) {
      const wasFull = item.end === 0 || item.end >= item.duration - 0.01;
      item.duration = info.duration;
      if (wasFull) item.end = info.duration;
      item.end = Math.min(item.end, info.duration);
      if ('srcEnd' in item && (item.srcEnd === 0 || wasFull)) item.srcEnd = info.duration;
    }
    item.ui.meta.textContent = describe(info);
    if (item.ui.noAudio) item.ui.noAudio.hidden = !!info.audio;
  } catch (e) {
    console.error(e);
    item.ui.meta.textContent = 'Konnte nicht analysiert werden: ' + (e.message || e);
  }
  item.ui.refresh();
  changed();
}

function describe(info) {
  const parts = [];
  if (info.video) {
    const v = info.video;
    const short = Math.min(v.displayWidth, v.displayHeight);
    const label = short >= 2100 ? '4K' : short >= 1400 ? '2.7K' : short >= 1000 ? '1080p' : short >= 700 ? '720p' : `${v.displayWidth}×${v.displayHeight}`;
    parts.push(label, (v.codec || '').toUpperCase(), Math.round(v.fps) + ' fps');
  }
  if (info.audio) parts.push('Ton ' + info.audio.codec); else parts.push('kein Ton');
  parts.push(fmt(info.duration));
  return parts.join(' · ');
}

function buildClipCard(c) {
  const badge = h('span', { class: 'badge' });
  const video = h('video', { src: c.url, controls: true, playsinline: true, preload: 'metadata' });
  video.addEventListener('loadedmetadata', () => {
    if (!c.info && isFinite(video.duration)) {
      c.duration = video.duration;
      if (c.end === 0) c.end = video.duration;
      c.ui.refresh(); changed();
    }
  });
  const seek = (t) => { try { video.currentTime = t; } catch (_) {} };
  const startF = timeField('Start', {
    get: () => c.start,
    set: (v) => { c.start = clamp(v, 0, Math.max(0, c.end - 0.1)); },
    max: () => c.duration, preview: seek,
  });
  const endF = timeField('Ende', {
    get: () => c.end,
    set: (v) => { c.end = clamp(v, c.start + 0.1, c.duration); },
    max: () => c.duration, preview: seek,
  });
  const volF = volumeField('Originalton', { get: () => c.volume, set: (v) => { c.volume = v; } });
  const meta = h('div', { class: 'meta' }, 'wird analysiert …');

  const card = h('div', { class: 'card' },
    h('div', { class: 'card-head' },
      badge,
      h('span', { class: 'name' }, c.file.name),
      h('button', { class: 'icon-btn', title: 'Nach oben', onclick: () => moveClip(c, -1) }, '↑'),
      h('button', { class: 'icon-btn', title: 'Nach unten', onclick: () => moveClip(c, 1) }, '↓'),
      h('button', { class: 'icon-btn', title: 'Entfernen', onclick: () => removeClip(c) }, '✕'),
    ),
    video, meta, startF.el, endF.el,
    h('div', { class: 'trim-btns' },
      h('button', { class: 'btn', onclick: () => { c.start =clamp(video.currentTime, 0, c.end - 0.1); c.ui.refresh(); changed(); } }, 'Start = hier'),
      h('button', { class: 'btn', onclick: () => { c.end = clamp(video.currentTime, c.start + 0.1, c.duration); c.ui.refresh(); changed(); } }, 'Ende = hier'),
      h('button', { class: 'btn', onclick: () => splitClip(c, video.currentTime) }, '✂ Teilen'),
    ),
    volF.el,
  );
  c.ui = {
    card, badge, video, meta,
    refresh: () => { startF.update(); endF.update(); volF.update(); },
  };
}

function moveClip(c, dir) {
  const i = state.clips.indexOf(c);
  const j = i + dir;
  if (j < 0 || j >= state.clips.length) return;
  [state.clips[i], state.clips[j]] = [state.clips[j], state.clips[i]];
  changed(true);
}

function removeClip(c) {
  state.clips = state.clips.filter((x) => x !== c);
  if (!urlInUse(c.url)) URL.revokeObjectURL(c.url);
  changed(true);
}

function splitClip(c, t) {
  if (t <= c.start + 0.1 || t >= c.end - 0.1) {
    alert('Spiel das Video bis zu der Stelle, an der geteilt werden soll (zwischen Start und Ende), dann nochmal „Teilen“ tippen.');
    return;
  }
  const n = { ...c, id: state.nextId++, start: t, end: c.end, ui: null };
  c.end = t;
  buildClipCard(n);
  if (n.info) n.ui.meta.textContent = describe(n.info);
  n.probe = Promise.resolve(c.probe).then(() => {
    if (!n.info && c.info) { n.info = c.info; n.duration = c.duration; n.ui.meta.textContent = describe(c.info); n.ui.refresh(); changed(); }
  });
  state.clips.splice(state.clips.indexOf(c) + 1, 0, n);
  c.ui.refresh(); n.ui.refresh();
  try { n.ui.video.currentTime = t; } catch (_) {}
  changed(true);
}

// ---------- Sounds ----------

function addSounds(files) {
  for (const file of files) {
    const s = {
      id: state.nextId++, file, url: URL.createObjectURL(file), info: null,
      duration: 0, srcStart: 0, srcEnd: 0, at: 0, volume: 1, fade: true,
    };
    buildSoundCard(s);
    state.sounds.push(s);
    s.probe = probeItem(s);
  }
  changed(true);
}

function buildSoundCard(s) {
  const badge = h('span', { class: 'badge sound' });
  const player = isVideoFile(s.file)
    ? h('video', { src: s.url, controls: true, playsinline: true, preload: 'metadata', style: 'max-height:160px' })
    : h('audio', { src: s.url, controls: true, preload: 'metadata' });
  player.addEventListener('loadedmetadata', () => {
    if (!s.info && isFinite(player.duration)) {
      s.duration = player.duration;
      if (s.srcEnd === 0) s.srcEnd = player.duration;
      s.ui.refresh(); changed();
    }
  });
  const seek = (t) => { try { player.currentTime = t; } catch (_) {} };
  const atF = timeField('Startet im Video bei', {
    get: () => s.at,
    set: (v) => { s.at = clamp(v, 0, Math.max(0, totalDuration() - 0.1)); },
    max: () => totalDuration(),
  });
  const fromF = timeField('Aus der Datei ab', {
    get: () => s.srcStart,
    set: (v) => { s.srcStart = clamp(v, 0, Math.max(0, s.srcEnd - 0.1)); },
    max: () => s.duration, preview: seek,
  });
  const toF = timeField('bis', {
    get: () => s.srcEnd,
    set: (v) => { s.srcEnd = clamp(v, s.srcStart + 0.1, s.duration); },
    max: () => s.duration, preview: seek,
  });
  const volF = volumeField('Lautstärke', { get: () => s.volume, set: (v) => { s.volume = v; } });
  const fade = h('input', { type: 'checkbox', checked: true });
  fade.addEventListener('change', () => { s.fade = fade.checked; });
  const meta = h('div', { class: 'meta' }, 'wird analysiert …');
  const noAudio = h('p', { class: 'warn', hidden: true }, 'Diese Datei hat keinen Ton und wird beim Export übersprungen.');

  const card = h('div', { class: 'card' },
    h('div', { class: 'card-head' },
      badge,
      h('span', { class: 'name' }, s.file.name),
      h('button', { class: 'icon-btn', title: 'Entfernen', onclick: () => removeSound(s) }, '✕'),
    ),
    player, meta, noAudio, atF.el, fromF.el, toF.el,
    h('div', { class: 'trim-btns' },
      h('button', { class: 'btn', onclick: () => { s.srcStart = clamp(player.currentTime, 0, s.srcEnd - 0.1); s.ui.refresh(); changed(); } }, 'Ab = hier'),
      h('button', { class: 'btn', onclick: () => { s.srcEnd = clamp(player.currentTime, s.srcStart + 0.1, s.duration); s.ui.refresh(); changed(); } }, 'Bis = hier'),
      h('button', { class: 'btn', onclick: () => { s.srcStart = 0; s.srcEnd = s.duration; s.ui.refresh(); changed(); } }, 'Ganze Datei'),
    ),
    volF.el,
    h('label', { class: 'check' }, fade, 'Sanft ein- und ausblenden'),
  );
  s.ui = {
    card, badge, meta, noAudio,
    refresh: () => { atF.update(); fromF.update(); toF.update(); volF.update(); },
  };
}

function removeSound(s) {
  state.sounds = state.sounds.filter((x) => x !== s);
  if (!urlInUse(s.url)) URL.revokeObjectURL(s.url);
  changed(true);
}

// ---------- Darstellung ----------

function changed(structural = false) {
  if (structural) {
    const cl = $('clips');
    cl.replaceChildren(...state.clips.map((c, i) => { c.ui.badge.textContent = i + 1; return c.ui.card; }));
    const sl = $('sounds');
    sl.replaceChildren(...state.sounds.map((s, i) => { s.ui.badge.textContent = '♪' + (i + 1); return s.ui.card; }));
    $('clipsEmpty').hidden = state.clips.length > 0;
    $('soundsEmpty').hidden = state.sounds.length > 0;
  }
  const total = totalDuration();
  // Sounds an neue Gesamtlänge anpassen
  for (const s of state.sounds) {
    if (s.at > Math.max(0, total - 0.1)) s.at = Math.max(0, total - 0.1);
    s.ui.refresh();
  }
  $('timelineSec').hidden = state.clips.length === 0;
  $('exportSec').hidden = state.clips.length === 0;
  $('total').textContent = 'Länge ' + fmt(total);
  drawTimeline(total);
  updateCompat();
}

function drawTimeline(total) {
  const tl = $('timeline');
  if (!state.clips.length || total <= 0) { tl.replaceChildren(); return; }
  const row = h('div', { class: 'tl-row' });
  let x = 0;
  state.clips.forEach((c, i) => {
    const d = Math.max(0, c.end - c.start);
    row.append(h('div', {
      class: 'tl-clip' + (i % 2 ? ' alt' : ''),
      style: `left:${(x / total) * 100}%;width:${(d / total) * 100}%`,
    }, String(i + 1)));
    x += d;
  });
  const rows = [row];
  state.sounds.forEach((s, i) => {
    const len = Math.min(Math.max(0, s.srcEnd - s.srcStart), total - s.at);
    const r = h('div', { class: 'tl-row' });
    if (len > 0) {
      r.append(h('div', {
        class: 'tl-sound',
        style: `left:${(s.at / total) * 100}%;width:${(len / total) * 100}%`,
      }, '♪' + (i + 1)));
    }
    rows.push(r);
  });
  tl.replaceChildren(...rows, h('div', { class: 'tl-scale' }, h('span', {}, '0:00'), h('span', {}, fmt(total))));
}

function selectedMode() {
  return document.querySelector('input[name=mode]:checked').value;
}

function updateCompat() {
  const copyRadio = document.querySelector('input[name=mode][value=copy]');
  const encRadio = document.querySelector('input[name=mode][value=encode]');
  const warn = $('copyWarn');
  const pending = state.clips.some((c) => !c.info);
  if (pending || !state.clips.length) {
    warn.hidden = true;
    copyRadio.disabled = false;
  } else {
    const comp = engine.copyCompatibility(state.clips);
    copyRadio.disabled = !comp.ok;
    warn.hidden = comp.ok;
    warn.textContent = comp.ok ? '' : comp.reason;
    if (!comp.ok && copyRadio.checked) encRadio.checked = true;
  }
  $('resRow').hidden = selectedMode() !== 'encode';
  $('exportBtn').disabled = state.exporting || !state.clips.length;
}

// ---------- Export ----------

let wakeLock = null;

async function exportNow() {
  if (state.exporting || !state.clips.length) return null;
  state.exporting = true;
  updateCompat();
  const prog = $('progress');
  prog.hidden = false;
  $('result').hidden = true;
  setProgress('Engine laden …', null);
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch (_) {}
  try {
    await Promise.all(state.clips.map((c) => c.probe));
    await Promise.all(state.sounds.map((s) => s.probe));
    const project = {
      clips: state.clips.map((c) => ({ file: c.file, info: c.info, start: c.start, end: c.end, volume: c.volume })),
      sounds: state.sounds
        .filter((s) => s.info && s.info.audio)
        .map((s) => ({ file: s.file, info: s.info, srcStart: s.srcStart, srcEnd: s.srcEnd, at: s.at, volume: s.volume, fade: s.fade })),
    };
    const res = await engine.exportVideo(project, {
      mode: selectedMode(),
      resolution: $('resolution').value,
      onStep: setProgress,
    });
    showResult(res);
    return res;
  } catch (e) {
    console.error(e);
    const msg = String(e && e.message || e);
    if (/terminat|abort/i.test(msg)) setProgress('Abgebrochen.', 0);
    else {
      setProgress('Fehler: ' + msg.split('\n')[0], 0);
      $('log').textContent = logLines.join('\n');
      document.querySelector('details.log').open = true;
    }
    return null;
  } finally {
    engine.unload(); // Speicher freigeben
    state.exporting = false;
    try { await wakeLock?.release(); } catch (_) {}
    wakeLock = null;
    updateCompat();
  }
}

function setProgress(text, frac) {
  $('pStep').textContent = text;
  const bar = $('pBar').parentElement;
  if (frac == null) { bar.classList.add('indet'); $('pPct').textContent = ''; }
  else {
    bar.classList.remove('indet');
    $('pBar').style.width = Math.round(frac * 100) + '%';
    $('pPct').textContent = Math.round(frac * 100) + ' %';
  }
}

function showResult(res) {
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.resultUrl = URL.createObjectURL(res.blob);
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const name = `Schnitt_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.mp4`;
  $('resultVideo').src = state.resultUrl;
  $('resultInfo').textContent = `${fmt(res.duration)} · ${(res.blob.size / 1048576).toFixed(1)} MB`;
  $('resultNotes').replaceChildren(...res.notes.map((n) => h('li', {}, n)));
  const dl = $('downloadBtn');
  dl.href = state.resultUrl;
  dl.download = name;
  state.resultFile = new File([res.blob], name, { type: 'video/mp4' });
  $('result').hidden = false;
  $('progress').hidden = true;
  $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function share() {
  const f = state.resultFile;
  if (!f) return;
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    try { await navigator.share({ files: [f] }); } catch (_) {}
  } else {
    $('downloadBtn').click();
  }
}

// ---------- Verdrahtung ----------

$('addClips').addEventListener('change', (e) => { addClips([...e.target.files]); e.target.value = ''; });
$('addSounds').addEventListener('change', (e) => { addSounds([...e.target.files]); e.target.value = ''; });
document.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener('change', updateCompat));
$('exportBtn').addEventListener('click', exportNow);
$('cancelBtn').addEventListener('click', () => engine.unload());
$('shareBtn').addEventListener('click', share);
document.querySelector('details.log').addEventListener('toggle', () => { $('log').textContent = logLines.join('\n'); });

try { if (localStorage.getItem('hintClosed') === '1') $('hint').hidden = true; } catch (_) {}
$('hintClose').addEventListener('click', () => {
  $('hint').hidden = true;
  try { localStorage.setItem('hintClosed', '1'); } catch (_) {}
});

window.addEventListener('beforeunload', (e) => {
  if (state.clips.length || state.exporting) { e.preventDefault(); e.returnValue = ''; }
});

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

changed(true);

// Zugriff für Tests in der Konsole
window.__schnitt = { state, engine, addClips, addSounds, exportNow };
