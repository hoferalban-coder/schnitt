// engine.js – Schnitt-Engine auf Basis von ffmpeg.wasm
// Läuft komplett im Browser (auch am iPhone). Keine Datei verlässt das Gerät.

import { FFmpeg } from './vendor/ffmpeg/index.js';

const CORE_URL = new URL('./vendor/core/ffmpeg-core.js', import.meta.url).href;
const WASM_URL = new URL('./vendor/core/ffmpeg-core.wasm', import.meta.url).href;

let ff = null;
let loadingPromise = null;
let mountCounter = 0;
const logLines = [];
const listeners = { log: null, progress: null, status: null };

export function on(event, fn) { listeners[event] = fn; }
export function getLog() { return logLines.join('\n'); }
export function isLoaded() { return !!ff; }

function status(text) { listeners.status && listeners.status(text); }

// Alle Aufträge nacheinander ausführen (ffmpeg kann nur eine Sache gleichzeitig).
let queue = Promise.resolve();
function serial(fn) {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
}

export async function load() {
  if (ff) return ff;
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    status('lädt');
    const f = new FFmpeg();
    f.on('log', ({ message }) => {
      logLines.push(message);
      if (logLines.length > 600) logLines.shift();
      listeners.log && listeners.log(message);
    });
    f.on('progress', ({ time }) => {
      listeners.progress && listeners.progress(time / 1e6);
    });
    await f.load({ coreURL: CORE_URL, wasmURL: WASM_URL });
    ff = f;
    status('bereit');
    return f;
  })();
  try { return await loadingPromise; }
  catch (e) { status('Fehler'); throw e; }
  finally { loadingPromise = null; }
}

// Gibt den Arbeitsspeicher frei (ffmpeg.wasm gibt Speicher sonst nie zurück).
export function unload() {
  if (ff) { try { ff.terminate(); } catch (_) {} }
  ff = null;
  status('nicht geladen');
}

// ---------- Zeitachse (gemeinsam für Oberfläche, Vorschau und Export) ----------

export const TRANSITIONS = [
  // [key, Name, xfade-Name]
  ['none', 'Keiner', null],
  ['fade', 'Überblenden', 'fade'],
  ['black', 'Schwarz', 'fadeblack'],
  ['white', 'Weiß', 'fadewhite'],
  ['wipe', 'Wischen', 'wipeleft'],
  ['slide', 'Schieben', 'slideleft'],
  ['circle', 'Kreis', 'circleopen'],
  ['zoom', 'Zoom', 'zoomin'],
];

export const LOOKS = [
  // [key, Name, ffmpeg-Filter, CSS-Vorschau]
  ['none', 'Keiner', null, ''],
  ['bw', 'S/W', 'hue=s=0', 'grayscale(1)'],
  ['warm', 'Warm', 'colorbalance=rs=0.08:gs=0.02:bs=-0.08:rm=0.05:bm=-0.05', 'sepia(0.22) saturate(1.15)'],
  ['cold', 'Kalt', 'colorbalance=rs=-0.07:bs=0.08:rm=-0.04:bm=0.06', 'saturate(0.92) hue-rotate(10deg) brightness(1.02)'],
  ['vintage', 'Vintage', 'curves=preset=vintage', 'sepia(0.4) contrast(0.9) saturate(0.85) brightness(1.05)'],
  ['vivid', 'Kräftig', 'eq=saturation=1.4:contrast=1.08', 'saturate(1.4) contrast(1.08)'],
  ['matte', 'Matt', 'eq=contrast=0.85:brightness=0.04:saturation=0.8', 'contrast(0.85) brightness(1.04) saturate(0.8)'],
];

export const ZOOM_AMOUNT = 0.18;   // Zoom-Effekt: 18 % über die Cliplänge
export const FADE_LEN = 0.6;       // Ein-/Ausblenden aus Schwarz

export const isImage = (c) => c.kind === 'image';

export function clipLength(c) {
  return isImage(c) ? (c.end - c.start) : (c.end - c.start) / (c.speed || 1);
}

// Startzeiten aller Clips inkl. Überlappung durch Übergänge
export function timeline(clips) {
  const lens = clips.map(clipLength);
  const out = [];
  clips.forEach((c, i) => {
    const dIn = i > 0 ? out[i - 1].dOut : 0;
    const t0 = i === 0 ? 0 : out[i - 1].t1 - dIn;
    let dOut = 0;
    if (c.trans && c.trans.type && c.trans.type !== 'none' && i < clips.length - 1) {
      dOut = Math.max(0, Math.min(c.trans.dur || 0.5, lens[i] / 2, lens[i + 1] / 2));
    }
    out.push({
      clip: c, i, t0, t1: t0 + lens[i], len: lens[i], dIn, dOut,
      trIn: dIn > 0 ? clips[i - 1].trans : null,
      trOut: dOut > 0 ? c.trans : null,
    });
  });
  return out;
}

export function totalLength(clips) {
  const tl = timeline(clips);
  return tl.length ? tl[tl.length - 1].t1 : 0;
}

// ---------- Hilfen ----------

const ext = (name) => {
  const m = /\.[a-z0-9]{1,5}$/i.exec(name || '');
  return m ? m[0].toLowerCase() : '.mp4';
};
const num = (x, d = 3) => Number(x).toFixed(d);
const parseRate = (r) => {
  if (!r || r === '0/0') return 0;
  const [a, b] = String(r).split('/').map(Number);
  return b ? a / b : a;
};
const even = (x) => Math.max(2, Math.round(x / 2) * 2);

// Datei ohne Kopieren in den Speicher einhängen (WORKERFS liest direkt aus der Datei).
async function mountFile(file, name) {
  const dir = `/m${++mountCounter}`;
  await ff.createDir(dir);
  const f = new File([file], name, { type: file.type });
  const ok = await ff.mount('WORKERFS', { files: [f] }, dir);
  if (!ok) throw new Error('Datei konnte nicht eingebunden werden');
  return { dir, path: `${dir}/${name}` };
}
async function unmount(m) {
  try { await ff.unmount(m.dir); } catch (_) {}
  try { await ff.deleteDir(m.dir); } catch (_) {}
}
async function rm(path) { try { await ff.deleteFile(path); } catch (_) {} }

async function run(args, what) {
  const code = await ff.exec(args);
  if (code !== 0) {
    const tail = logLines.slice(-14).join('\n');
    throw new Error(`${what} fehlgeschlagen (Code ${code}).\n${tail}`);
  }
}

async function ffprobeText(args) {
  await ff.ffprobe([...args, '-o', '/probe.txt']);
  let txt = '';
  try { txt = await ff.readFile('/probe.txt', 'utf8'); } catch (_) {}
  await rm('/probe.txt');
  return txt;
}

// ---------- Analyse ----------

export function probe(file) { return serial(() => probeNow(file)); }

async function probeNow(file) {
  await load();
  const m = await mountFile(file, 'probe' + ext(file.name));
  try {
    const txt = await ffprobeText([
      '-v', 'error',
      '-show_entries',
      'format=duration,start_time:stream=index,codec_type,codec_name,profile,pix_fmt,width,height,avg_frame_rate,r_frame_rate,sample_rate,channels:stream_tags=rotate:stream_side_data=rotation',
      '-of', 'json', m.path,
    ]);
    const j = JSON.parse(txt || '{}');
    const streams = j.streams || [];
    const vs = streams.find((s) => s.codec_type === 'video' && s.width);
    const as = streams.find((s) => s.codec_type === 'audio');
    let video = null;
    if (vs) {
      let rot = 0;
      if (vs.tags && vs.tags.rotate) rot = Number(vs.tags.rotate);
      const sd = (vs.side_data_list || []).find((d) => d.rotation !== undefined);
      if (sd) rot = Number(sd.rotation);
      rot = ((Math.round(rot) % 360) + 360) % 360;
      const swap = rot === 90 || rot === 270;
      video = {
        codec: vs.codec_name,
        pixFmt: vs.pix_fmt,
        width: vs.width,
        height: vs.height,
        rotation: rot,
        displayWidth: swap ? vs.height : vs.width,
        displayHeight: swap ? vs.width : vs.height,
        fps: parseRate(vs.avg_frame_rate) || parseRate(vs.r_frame_rate),
      };
    }
    const audio = as ? {
      codec: as.codec_name,
      rate: Number(as.sample_rate) || 0,
      channels: Number(as.channels) || 0,
    } : null;
    const fmt = j.format || {};
    return {
      duration: Number(fmt.duration) || 0,
      startTime: Number(fmt.start_time) || 0,
      video,
      audio,
    };
  } finally {
    await unmount(m);
  }
}

// Zeiten aller Schlüsselbilder (nur Pakete lesen, nichts dekodieren → schnell).
async function keyframeTimes(path) {
  const txt = await ffprobeText([
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', path,
  ]);
  const out = [];
  for (const line of txt.split('\n')) {
    const [t, flags] = line.trim().split(',');
    if (flags && flags.includes('K')) {
      const v = parseFloat(t);
      if (isFinite(v)) out.push(v);
    }
  }
  return out.sort((a, b) => a - b);
}

// ---------- Prüfen, ob verlustfrei möglich ----------

export function copyCompatibility(clips) {
  if (!clips.length) return { ok: false, reason: 'Noch keine Clips.' };
  const first = clips[0].info;
  if (!first || !first.video) return { ok: false, reason: 'Clip 1 hat kein Bild.' };
  for (let i = 0; i < clips.length; i++) {
    const inf = clips[i].info;
    if (!inf) return { ok: false, reason: 'Clips werden noch analysiert.' };
    const v = inf.video;
    if (!v) return { ok: false, reason: `Clip ${i + 1} hat kein Bild.` };
    if (i === 0) continue;
    const v0 = first.video;
    if (v.codec !== v0.codec || v.width !== v0.width || v.height !== v0.height ||
        v.rotation !== v0.rotation || v.pixFmt !== v0.pixFmt || Math.abs(v.fps - v0.fps) > 0.5) {
      return { ok: false, reason: `Clip ${i + 1} hat ein anderes Format als Clip 1 (Auflösung, Bildrate oder Codec). Verlustfrei geht nur bei gleichen Videos, z. B. alle von derselben Kamera mit gleichen Einstellungen.` };
    }
    const a = inf.audio, a0 = first.audio;
    if (!!a !== !!a0 || (a && (a.codec !== a0.codec || a.rate !== a0.rate || a.channels !== a0.channels))) {
      return { ok: false, reason: `Die Tonspur von Clip ${i + 1} passt nicht zu Clip 1.` };
    }
  }
  return { ok: true };
}

export function isAdjusted(c) {
  return Math.abs(c.bright || 0) > 0.005 || Math.abs(c.contrast || 0) > 0.005 || Math.abs(c.sat || 0) > 0.005;
}
export function hasEffects(c) {
  return (c.look && c.look !== 'none') || (c.motion && c.motion !== 'none') || c.fadeIn || c.fadeOut;
}

// Geht der verlustfreie Export für dieses Projekt?
export function canCopy(project) {
  const { clips } = project;
  if (project.format && project.format !== 'original') return { ok: false, reason: 'Das Format wurde geändert (z. B. 9:16). Dafür muss neu berechnet werden.' };
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const n = i + 1;
    if (isImage(c)) return { ok: false, reason: `Clip ${n} ist ein Foto. Mit Fotos muss neu berechnet werden.` };
    if ((c.speed || 1) !== 1) return { ok: false, reason: `Clip ${n} hat ein anderes Tempo. Dafür muss neu berechnet werden.` };
    if (isAdjusted(c)) return { ok: false, reason: `Clip ${n} hat Farb-Anpassungen. Dafür muss neu berechnet werden.` };
    if (hasEffects(c)) return { ok: false, reason: `Clip ${n} hat einen Filter oder Effekt. Dafür muss neu berechnet werden.` };
    if (c.trans && c.trans.type && c.trans.type !== 'none' && i < clips.length - 1) return { ok: false, reason: `Nach Clip ${n} ist ein Übergang. Dafür muss neu berechnet werden.` };
  }
  return copyCompatibility(clips);
}

const ASPECTS = { '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1, '4:5': 4 / 5 };

function dims(c) {
  const inf = c.info || {};
  if (inf.video) return { w: inf.video.displayWidth, h: inf.video.displayHeight };
  if (inf.image) return { w: inf.image.width, h: inf.image.height };
  return { w: 1920, h: 1080 };
}

// Ausgabegröße für „Neu berechnen“
export function outputSize(project, resolution) {
  const d0 = dims(project.clips[0]);
  const srcShort = Math.min(d0.w, d0.h);
  const ar = ASPECTS[project.format] || d0.w / d0.h;
  const wantShort = resolution === '720' ? 720 : resolution === 'original' ? srcShort : 1080;
  const short = Math.min(wantShort, Math.max(srcShort, 360));
  let W, H;
  if (ar >= 1) { H = short; W = short * ar; } else { W = short; H = short / ar; }
  const firstVideo = project.clips.find((c) => c.info && c.info.video);
  const fps = Math.min(60, Math.max(24, Math.round((firstVideo && firstVideo.info.video.fps) || 30)));
  return { W: even(W), H: even(H), fps };
}

function atempo(sp) {
  const f = [];
  let r = sp;
  while (r < 0.5) { f.push('atempo=0.5'); r /= 0.5; }
  while (r > 2) { f.push('atempo=2'); r /= 2; }
  f.push(`atempo=${num(r, 4)}`);
  return f;
}

// ---------- Ton-Mischung ----------

function soundChains(sounds, firstInputIndex, total) {
  const parts = [];
  const labels = [];
  let idx = firstInputIndex;
  sounds.forEach((s, j) => {
    const myIdx = idx++;
    const srcLen = Math.max(0, s.srcEnd - s.srcStart);
    const effLen = Math.min(srcLen, total - s.at);
    if (effLen <= 0.05) return;
    const base = s.info ? s.info.startTime : 0;
    let chain = `[${myIdx}:a]atrim=start=${num(base + s.srcStart)}:end=${num(base + s.srcStart + effLen)},asetpts=PTS-STARTPTS,aresample=48000,volume=${num(s.volume, 2)}`;
    if (s.fade) {
      const d = Math.min(1.5, effLen / 3);
      chain += `,afade=t=in:st=0:d=${num(d, 2)},afade=t=out:st=${num(Math.max(0, effLen - d))}:d=${num(d, 2)}`;
    }
    const ms = Math.round(s.at * 1000);
    if (ms > 0) chain += `,adelay=${ms}:all=1`;
    chain += `[s${j}]`;
    parts.push(chain);
    labels.push(`[s${j}]`);
  });
  return { parts, labels };
}

function mixGraph(baseLabel, sounds, firstInput, total) {
  const sc = soundChains(sounds, firstInput, total);
  const g = [...sc.parts];
  if (sc.labels.length) {
    g.push(`${baseLabel}${sc.labels.join('')}amix=inputs=${sc.labels.length + 1}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.97[aout]`);
  } else {
    g.push(`${baseLabel}anull[aout]`);
  }
  return g;
}

// ---------- Export ----------

/**
 * project: { format, fit, clips: [...], sounds: [...] }
 *   clip: {kind, file, info, start, end, volume, speed, bright, contrast, sat, look, motion, fadeIn, fadeOut, trans}
 *   sound: {file, info, srcStart, srcEnd, at, volume, fade}
 * opts: { mode: 'copy' | 'encode', resolution: '1080' | '720' | 'original', onStep(text, fraction) }
 */
export function exportVideo(project, opts) { return serial(() => exportNow(project, opts)); }

async function exportNow(project, opts) {
  const { clips, sounds } = project;
  const step = opts.onStep || (() => {});
  const notes = [];
  if (!clips.length) throw new Error('Keine Clips.');
  await load();

  const mounts = [];
  const temp = [];
  const OUT = '/out.mp4';
  try {
    await rm(OUT);
    step('Dateien vorbereiten …', null);
    const clipPaths = [];
    for (let i = 0; i < clips.length; i++) {
      const m = await mountFile(clips[i].file, `c${i}${isImage(clips[i]) ? '.jpg' : ext(clips[i].file.name)}`);
      mounts.push(m); clipPaths.push(m.path);
    }
    const soundPaths = [];
    for (let j = 0; j < sounds.length; j++) {
      const m = await mountFile(sounds[j].file, `s${j}${ext(sounds[j].file.name)}`);
      mounts.push(m); soundPaths.push(m.path);
    }

    let total;
    if (opts.mode === 'copy') {
      total = await exportCopy(project, clipPaths, soundPaths, notes, step, temp, OUT);
    } else {
      total = await exportEncode(project, opts, clipPaths, soundPaths, step, OUT);
    }
    listeners.progress = null;

    step('Fertig, Datei wird vorbereitet …', 1);
    const data = await ff.readFile(OUT);
    await rm(OUT);
    const blob = new Blob([data.buffer], { type: 'video/mp4' });
    return { blob, duration: total, notes };
  } finally {
    listeners.progress = null;
    for (const t of temp) await rm(t);
    for (const m of mounts) await unmount(m);
  }
}

// Verlustfrei: Video nur kopieren (concat mit inpoint/outpoint), Ton mischen.
async function exportCopy(project, clipPaths, soundPaths, notes, step, temp, OUT) {
  const { clips, sounds } = project;
  const comp = canCopy(project);
  if (!comp.ok) throw new Error(comp.reason);
  const videoCodec = clips[0].info.video.codec;
  const clipAudio = !!clips[0].info.audio;
  const listLines = [];
  const volumes = [];
  let total = 0;
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const st = c.info.startTime || 0;
    let inAbs = st + c.start;
    if (c.start > 0.02) {
      step(`Clip ${i + 1}: Schnittpunkte suchen …`, null);
      const kfs = await keyframeTimes(clipPaths[i]);
      let snap = st;
      for (const k of kfs) { if (k <= inAbs + 0.001) snap = k; else break; }
      if (inAbs - snap > 0.04) notes.push(`Clip ${i + 1} beginnt ${num(inAbs - snap, 2)} s früher als eingestellt (nächstes Schlüsselbild).`);
      inAbs = snap;
    }
    const outAbs = st + c.end;
    const d = outAbs - inAbs;
    listLines.push(`file '${clipPaths[i]}'`, `inpoint ${num(inAbs, 6)}`);
    if (c.end < c.info.duration - 0.02) listLines.push(`outpoint ${num(outAbs, 6)}`);
    if (Math.abs(c.volume - 1) > 0.005) volumes.push({ a: total, b: total + d, v: c.volume });
    total += d;
  }
  await ff.writeFile('/list.txt', new TextEncoder().encode(listLines.join('\n') + '\n'));
  temp.push('/list.txt');

  const tag = videoCodec === 'hevc' ? ['-tag:v', 'hvc1'] : [];
  const needMix = sounds.length > 0 || volumes.length > 0;
  const args = ['-f', 'concat', '-safe', '0', '-i', '/list.txt'];
  if (!needMix) {
    args.push('-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', ...tag, OUT);
  } else {
    let nextInput = 1;
    let baseLabel = '[0:a]';
    if (!clipAudio) {
      args.push('-f', 'lavfi', '-t', num(total), '-i', 'anullsrc=r=48000:cl=stereo');
      baseLabel = `[${nextInput}:a]`;
      nextInput++;
    }
    for (const p of soundPaths) args.push('-i', p);
    const volChain = volumes.map((x) => `volume=enable='between(t,${num(x.a)},${num(x.b)})':volume=${num(x.v, 2)}`).join(',');
    const graph = [`${baseLabel}aresample=48000${volChain ? ',' + volChain : ''}[base]`, ...mixGraph('[base]', sounds, nextInput, total)];
    args.push('-filter_complex', graph.join(';'), '-map', '0:v:0', '-map', '[aout]',
      '-c:v', 'copy', ...tag, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', num(total), OUT);
  }
  on('progress', (t) => step('Video zusammensetzen …', Math.min(1, t / Math.max(total, 0.1))));
  step('Video zusammensetzen …', 0);
  await run(args, 'Zusammensetzen');
  return total;
}

// Fade-Effekte (aus/zu Schwarz) gelten nur an Clip-Enden ohne Übergang.
export function fadeDurations(seg) {
  const c = seg.clip;
  const fd = Math.min(FADE_LEN, seg.len / 2);
  return {
    fin: c.fadeIn && seg.dIn === 0 ? fd : 0,
    fout: c.fadeOut && seg.dOut === 0 ? fd : 0,
  };
}

// Bildkette eines Clips für einen Ausschnitt (lokale Zeit L0, k Bilder)
function videoChain(seg, L0, k, W, H, fps, fit) {
  const c = seg.clip;
  const img = isImage(c);
  const sp = img ? 1 : (c.speed || 1);
  const v = ['setpts=PTS-STARTPTS'];
  if (sp !== 1) v.push(`setpts=PTS/${num(sp, 4)}`);
  if (fit === 'cover') v.push(`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`);
  else v.push(`scale=${W}:${H}:force_original_aspect_ratio=decrease`, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`);
  v.push('setsar=1', `fps=${fps}`, 'tpad=stop_mode=clone:stop_duration=3', `trim=end_frame=${k}`, 'setpts=PTS-STARTPTS');
  if (c.motion === 'in' || c.motion === 'out') {
    const N = Math.max(1, Math.round(seg.len * fps) - 1);
    const off = Math.round(L0 * fps);
    const p = `min(1,(on+${off})/${N})`;
    const z = c.motion === 'in' ? `1+${ZOOM_AMOUNT}*${p}` : `${1 + ZOOM_AMOUNT}-${ZOOM_AMOUNT}*${p}`;
    v.push(`zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${fps}`, 'setsar=1');
  }
  if (isAdjusted(c)) v.push(`eq=brightness=${num((c.bright || 0) * 0.15, 4)}:contrast=${num(1 + (c.contrast || 0) * 0.5, 4)}:saturation=${num(1 + (c.sat || 0), 4)}`);
  const look = LOOKS.find((l) => l[0] === c.look);
  if (look && look[2]) v.push(look[2]);
  const { fin, fout } = fadeDurations(seg);
  const L1 = L0 + k / fps;
  if (fin && L0 < fin) v.push(`fade=t=in:st=0:d=${num(fin - L0)}`);
  if (fout && L1 > seg.len - fout) v.push(`fade=t=out:st=${num(Math.max(0, seg.len - fout - L0))}:d=${num(fout)}`);
  v.push('format=yuv420p');
  return v.join(',');
}

// Eingabe-Argumente eines Clips ab lokaler Zeit L0 für eine Dauer (Sekunden Ausgabe)
function clipInput(seg, path, L0, dur, fps) {
  const c = seg.clip;
  if (isImage(c)) return ['-loop', '1', '-framerate', String(fps), '-t', num(dur + 0.3), '-i', path];
  const sp = c.speed || 1;
  const s = c.start + L0 * sp;
  return ['-ss', num(s), '-t', num(Math.min(dur * sp + 0.15, c.end - s + 0.05)), '-i', path];
}

// Neu berechnen. Damit es auch am iPhone mit wenig Speicher geht:
// 1) Bild in kurzen Stücken (Clip-Mitte bzw. Übergang) berechnen, jeweils nur 1–2 Videos offen,
// 2) Stücke verlustfrei aneinanderhängen und den ganzen Ton in einem Durchgang dazumischen.
async function exportEncode(project, opts, clipPaths, soundPaths, step, OUT) {
  const { clips, sounds } = project;
  const { W, H, fps } = outputSize(project, opts.resolution);
  const fit = project.fit === 'contain' ? 'contain' : 'cover';
  const tl = timeline(clips);
  const total = tl[tl.length - 1].t1;
  const F = (t) => Math.round(t * fps);
  const enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(fps), '-an'];

  // Stücke planen
  const pieces = [];
  tl.forEach((seg, i) => {
    const b0 = F(seg.t0 + seg.dIn);
    const b1 = F(seg.t1 - seg.dOut);
    if (b1 > b0) pieces.push({ kind: 'body', seg, i, k: b1 - b0, L0: seg.dIn });
    if (seg.dOut > 0) {
      const nx = tl[i + 1];
      const k = F(seg.t1) - F(nx.t0);
      if (k > 0) pieces.push({ kind: 'trans', a: seg, b: nx, i, k, d: seg.dOut });
    }
  });
  const frames = pieces.reduce((a, p) => a + p.k, 0);

  const files = [];
  let doneFrames = 0;
  try {
    for (let n = 0; n < pieces.length; n++) {
      const p = pieces[n];
      const name = `/p${n}.mp4`;
      const dur = p.k / fps;
      let args;
      if (p.kind === 'body') {
        args = [...clipInput(p.seg, clipPaths[p.i], p.L0, dur, fps),
          '-filter_complex', `[0:v]${videoChain(p.seg, p.L0, p.k, W, H, fps, fit)}[v]`, '-map', '[v]'];
      } else {
        const tr = TRANSITIONS.find((t) => t[0] === p.a.clip.trans.type);
        const aL0 = p.a.len - p.d;
        args = [...clipInput(p.a, clipPaths[p.i], aL0, dur, fps), ...clipInput(p.b, clipPaths[p.i + 1], 0, dur, fps),
          '-filter_complex',
          `[0:v]${videoChain(p.a, aL0, p.k, W, H, fps, fit)}[a];[1:v]${videoChain(p.b, 0, p.k, W, H, fps, fit)}[b];` +
          `[a][b]xfade=transition=${tr ? tr[2] : 'fade'}:duration=${num(dur, 4)}:offset=0[v]`,
          '-map', '[v]'];
      }
      args.push(...enc, '-frames:v', String(p.k), name);
      const label = p.kind === 'body' ? `Clip ${p.i + 1}` : `Übergang ${p.i + 1}→${p.i + 2}`;
      const base = doneFrames;
      on('progress', (t) => step(`Bild berechnen (${label}) …`, Math.min(0.95, (base + t * fps) / frames * 0.95)));
      step(`Bild berechnen (${label}) …`, (base / frames) * 0.95);
      await run(args, `${label} berechnen`);
      files.push(name);
      doneFrames += p.k;
    }

    // Stücke verbinden + Ton
    await ff.writeFile('/pieces.txt', new TextEncoder().encode(files.map((f) => `file '${f}'`).join('\n') + '\n'));
    const args = ['-f', 'concat', '-safe', '0', '-i', '/pieces.txt'];
    let idx = 1;
    const graph = [];
    tl.forEach((seg, i) => {
      const c = seg.clip;
      const len = seg.len;
      const img = isImage(c);
      let lbl;
      if (!img && c.info && c.info.audio) {
        args.push('-ss', num(c.start), '-t', num(c.end - c.start), '-i', clipPaths[i]);
        lbl = `[${idx++}:a]`;
      } else {
        args.push('-f', 'lavfi', '-t', num(len + 0.2), '-i', 'anullsrc=r=48000:cl=stereo');
        lbl = `[${idx++}:a]`;
      }
      const a = ['asetpts=PTS-STARTPTS'];
      const sp = img ? 1 : (c.speed || 1);
      if (sp !== 1 && !img && c.info.audio) a.push(...atempo(sp));
      a.push('aresample=48000', 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo', `volume=${num(img ? 1 : c.volume, 2)}`);
      const { fin, fout } = fadeDurations(seg);
      if (fin) a.push(`afade=t=in:st=0:d=${num(fin)}`);
      if (fout) a.push(`afade=t=out:st=${num(Math.max(0, len - fout))}:d=${num(fout)}`);
      a.push(`apad=whole_dur=${num(len)}`, `atrim=duration=${num(len)}`, 'asetpts=PTS-STARTPTS');
      graph.push(`${lbl}${a.join(',')}[a${i}]`);
    });
    let cur = '[a0]';
    for (let i = 1; i < tl.length; i++) {
      const d = tl[i - 1].dOut;
      if (d > 0) graph.push(`${cur}[a${i}]acrossfade=d=${num(d)}[xa${i}]`);
      else graph.push(`${cur}[a${i}]concat=n=2:v=0:a=1[xa${i}]`);
      cur = `[xa${i}]`;
    }
    for (const p of soundPaths) args.push('-i', p);
    graph.push(...mixGraph(cur, sounds, idx, total));
    args.push('-filter_complex', graph.join(';'), '-map', '0:v:0', '-map', '[aout]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-t', num(total), OUT);
    on('progress', (t) => step('Ton mischen und zusammenfügen …', 0.95 + 0.05 * Math.min(1, t / Math.max(total, 0.1))));
    step('Ton mischen und zusammenfügen …', 0.95);
    await run(args, 'Zusammenfügen');
  } finally {
    for (const f of files) await rm(f);
    await rm('/pieces.txt');
  }
  return total;
}

// Für Tests: kurze Testvideos direkt im Browser erzeugen.
export function makeTestClip(o) { return serial(() => makeTestClipNow(o)); }

async function makeTestClipNow({ seconds = 3, size = '640x360', rate = 30, freq = 440, codec = 'libx264', name = 'test.mp4', withAudio = true, image = false } = {}) {
  await load();
  if (image) {
    await run(['-f', 'lavfi', '-i', `testsrc2=size=${size}:duration=1`, '-frames:v', '1', '/' + name], 'Testbild');
    const data = await ff.readFile('/' + name);
    await rm('/' + name);
    return new File([data.buffer], name, { type: 'image/jpeg' });
  }
  const args = ['-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${rate}:duration=${seconds}`];
  if (withAudio) args.push('-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}:sample_rate=48000`);
  args.push('-c:v', codec, '-g', String(rate), '-pix_fmt', 'yuv420p');
  if (codec === 'libx264') args.push('-preset', 'ultrafast');
  if (withAudio) args.push('-c:a', 'aac', '-ac', '2');
  args.push('/' + name);
  await run(args, 'Testclip');
  const data = await ff.readFile('/' + name);
  await rm('/' + name);
  return new File([data.buffer], name, { type: 'video/mp4' });
}
