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
    const tail = logLines.slice(-12).join('\n');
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

// Geht der verlustfreie Export für dieses Projekt?
export function canCopy(project) {
  const { clips } = project;
  if (project.format && project.format !== 'original') return { ok: false, reason: 'Das Format wurde geändert (z. B. 9:16). Dafür muss neu berechnet werden.' };
  for (let i = 0; i < clips.length; i++) {
    if ((clips[i].speed || 1) !== 1) return { ok: false, reason: `Clip ${i + 1} hat ein anderes Tempo. Dafür muss neu berechnet werden.` };
    if (isAdjusted(clips[i])) return { ok: false, reason: `Clip ${i + 1} hat Farb-Anpassungen. Dafür muss neu berechnet werden.` };
  }
  return copyCompatibility(clips);
}

const ASPECTS = { '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1, '4:5': 4 / 5 };

// Ausgabegröße für „Neu berechnen“
export function outputSize(project, resolution) {
  const v0 = project.clips[0].info.video;
  const srcShort = Math.min(v0.displayWidth, v0.displayHeight);
  let ar = ASPECTS[project.format] || v0.displayWidth / v0.displayHeight;
  const wantShort = resolution === '720' ? 720 : resolution === 'original' ? srcShort : 1080;
  const short = Math.min(wantShort, Math.max(srcShort, 360));
  let W, H;
  if (ar >= 1) { H = short; W = short * ar; } else { W = short; H = short / ar; }
  const fps = Math.min(60, Math.max(24, Math.round(v0.fps || 30)));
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

// ---------- Export ----------

/**
 * project: { clips: [{file, info, start, end, volume}], sounds: [{file, info, srcStart, srcEnd, at, volume, fade}] }
 * opts: { mode: 'copy' | 'encode', resolution: '1080' | 'original', onStep(text, fraction) }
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
    // Alle Eingaben einhängen
    const clipPaths = [];
    for (let i = 0; i < clips.length; i++) {
      const m = await mountFile(clips[i].file, `c${i}${ext(clips[i].file.name)}`);
      mounts.push(m); clipPaths.push(m.path);
    }
    const soundPaths = [];
    for (let j = 0; j < sounds.length; j++) {
      const m = await mountFile(sounds[j].file, `s${j}${ext(sounds[j].file.name)}`);
      mounts.push(m); soundPaths.push(m.path);
    }

    let listLines = [];
    let total = 0;
    let videoCodec = 'h264';
    let clipAudio = true;
    let volumes = []; // [{a, b, v}] auf der Zeitachse (nur im Kopier-Modus nötig)

    if (opts.mode === 'copy') {
      const comp = canCopy(project);
      if (!comp.ok) throw new Error(comp.reason);
      videoCodec = clips[0].info.video.codec;
      clipAudio = !!clips[0].info.audio;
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
    } else {
      // Neu berechnen: jeden Clip auf ein einheitliches Format bringen
      const { W, H, fps } = outputSize(project, opts.resolution);
      const fit = project.fit === 'contain' ? 'contain' : 'cover';
      for (let i = 0; i < clips.length; i++) {
        const c = clips[i];
        const sp = c.speed || 1;
        const srcLen = c.end - c.start;
        const d = srcLen / sp;
        const seg = `/seg${i}.mp4`;
        temp.push(seg);
        const args = ['-ss', num(c.start), '-t', num(srcLen), '-i', clipPaths[i]];
        let aIn = '0:a';
        if (!c.info.audio) { args.push('-f', 'lavfi', '-t', num(d), '-i', 'anullsrc=r=48000:cl=stereo'); aIn = '1:a'; }
        const v = ['setpts=PTS-STARTPTS'];
        if (sp !== 1) v.push(`setpts=PTS/${num(sp, 4)}`);
        if (fit === 'cover') v.push(`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`);
        else v.push(`scale=${W}:${H}:force_original_aspect_ratio=decrease`, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`);
        v.push('setsar=1');
        if (isAdjusted(c)) v.push(`eq=brightness=${num((c.bright || 0) * 0.15, 4)}:contrast=${num(1 + (c.contrast || 0) * 0.5, 4)}:saturation=${num(1 + (c.sat || 0), 4)}`);
        v.push(`fps=${fps}`, 'format=yuv420p');
        const a = ['asetpts=PTS-STARTPTS'];
        if (sp !== 1 && c.info.audio) a.push(...atempo(sp));
        a.push('aresample=48000', 'aformat=sample_rates=48000:channel_layouts=stereo', `volume=${num(c.volume, 2)}`);
        const vf = `[0:v]${v.join(',')}[v]`;
        const af = `[${aIn}]${a.join(',')}[a]`;
        args.push('-filter_complex', `${vf};${af}`, '-map', '[v]', '-map', '[a]', '-t', num(d),
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', seg);
        listeners.progress = null;
        const base = total;
        on('progress', (t) => step(`Clip ${i + 1} von ${clips.length} neu berechnen …`, Math.min(1, t / d)));
        step(`Clip ${i + 1} von ${clips.length} neu berechnen …`, 0);
        await run(args, `Clip ${i + 1} berechnen`);
        listLines.push(`file '${seg}'`);
        total = base + d;
      }
      videoCodec = 'h264';
      clipAudio = true;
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
      const graph = [`${baseLabel}aresample=48000${volChain ? ',' + volChain : ''}[base]`];
      const sc = soundChains(sounds, nextInput, total);
      graph.push(...sc.parts);
      if (sc.labels.length) {
        graph.push(`[base]${sc.labels.join('')}amix=inputs=${sc.labels.length + 1}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.97[aout]`);
      } else {
        graph.push('[base]anull[aout]');
      }
      args.push('-filter_complex', graph.join(';'), '-map', '0:v:0', '-map', '[aout]',
        '-c:v', 'copy', ...tag, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-t', num(total), OUT);
    }

    on('progress', (t) => step('Video zusammensetzen …', Math.min(1, t / Math.max(total, 0.1))));
    step('Video zusammensetzen …', 0);
    await run(args, 'Zusammensetzen');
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

// Für Tests: kurze Testvideos direkt im Browser erzeugen.
export function makeTestClip(o) { return serial(() => makeTestClipNow(o)); }

async function makeTestClipNow({ seconds = 3, size = '640x360', rate = 30, freq = 440, codec = 'libx264', name = 'test.mp4', withAudio = true } = {}) {
  await load();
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
