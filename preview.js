// preview.js – spielt das ganze Projekt (Clips, Fotos, Übergänge, Effekte, Sounds) so ab, wie es exportiert wird.
//
// Damit es auch am iPhone flüssig läuft:
// - Die Uhr folgt dem gerade laufenden Video. Es wird beim Abspielen nie im Haupt-Video gesprungen
//   (Springen = kurzes Einfrieren). Nur Neben-Ebenen (Übergänge) und Sounds werden nachgezogen.
// - Musik/Sounds werden, wenn möglich, als Audiopuffer über Web Audio abgespielt (kein Konflikt mit dem Video,
//   sauberes Ein-/Ausblenden). Große Dateien laufen als <audio>.
// - Der Videoton läuft direkt über das Video-Element; Web Audio nur, wenn lauter/leiser nötig ist.
// - Beim Wischen über die Zeitleiste wird schnell zum nächsten Schlüsselbild gesprungen (fastSeek) und beim Loslassen
//   aufs genaue Bild. Solange ein Video noch kein Bild hat, wird das Vorschaubild der Zeitleiste gezeigt.
// - Stil-Werte werden nur geschrieben, wenn sie sich ändern.

import { timeline, isImage, LOOKS, ZOOM_AMOUNT, fadeDurations } from './engine.js?v=4';

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const now = () => performance.now();

// Kann der Browser die Lautstärke von Medien-Elementen setzen? (iPhone: nein, nur stumm/laut)
const VOL_OK = (() => { try { const a = document.createElement('audio'); a.volume = 0.5; return Math.abs(a.volume - 0.5) < 0.01; } catch (_) { return false; } })();
const BUFFER_MAX = 45 * 1048576; // bis 45 MB als Audiopuffer, größer als <audio>

function setStyle(L, k, v) {
  if (L.st[k] === v) return;
  L.st[k] = v;
  L.el.style[k] = v;
}

export class Preview {
  /**
   * box: Element für die Ebenen
   * p: { clips(), sounds(), fit(), filter(clip), thumb(clip, srcTime) }
   * cb: { onTime(T), onPlay(bool) }
   */
  constructor(box, p, cb) {
    this.box = box; this.p = p; this.cb = cb;
    this.layers = new Map(); // key -> Ebene
    this.auds = new Map();   // sound.id -> <audio> (Ersatz, wenn kein Puffer)
    this.bufs = new Map();   // url -> {state: 'load'|'ok'|'fail', buf}
    this.nodes = new Map();  // sound.id -> {src, gain, off0, at0}
    this.T = 0;
    this.playing = false;
    this.running = false;    // Uhr läuft wirklich (Video hat begonnen)
    this.scrubbing = false;
    this.loop = false;
    this.range = null;
    this.ctx = null;
    this.raf = 0;
    this.lastNow = 0;
    this.stall = 0;
    this.vt = { key: null, val: -1, at: 0 };
    this.override = null;    // {clip, t}: Bild beim Ziehen der Griffe
    this.poster = document.createElement('img');
    this.poster.className = 'pv-poster';
    this.poster.alt = '';
    this.posterSrc = '';
    this.flash = document.createElement('div');
    this.flash.className = 'pv-flash';
    box.append(this.poster, this.flash);
    this.stats = { frames: 0, maxGap: 0, seeksMain: 0, seeksSide: 0, soundRestarts: 0 };
  }

  tl() { return timeline(this.p.clips()); }
  total(tl = this.tl()) { return tl.length ? tl[tl.length - 1].t1 : 0; }

  // ---------- Ebenen ----------

  keyOf(seg) { return `${seg.clip.url}|${seg.i % 2}`; }

  layer(seg) {
    const key = this.keyOf(seg);
    let L = this.layers.get(key);
    if (!L) {
      const img = isImage(seg.clip);
      const el = document.createElement(img ? 'img' : 'video');
      el.className = 'pv';
      if (img) { el.decoding = 'async'; el.alt = ''; }
      else {
        el.playsInline = true;
        el.setAttribute('playsinline', '');
        el.setAttribute('webkit-playsinline', '');
        el.preload = 'auto';
        el.disableRemotePlayback = true;
      }
      el.src = seg.clip.url;
      this.box.insertBefore(el, this.poster);
      L = { key, el, img, gain: null, unlocked: img, pending: null, wanted: false, st: {}, fixAt: 0, frame: img };
      if (!img) {
        el.addEventListener('seeked', () => {
          L.frame = true;
          if (L.pending) { const p = L.pending; L.pending = null; this.seekNow(L, p.t, p.fast); }
          else if (!this.playing) this.updatePoster();
        });
        el.addEventListener('loadeddata', () => { L.frame = true; if (!this.playing) this.updatePoster(); });
        el.addEventListener('waiting', () => { L.waiting = true; });
        for (const ev of ['playing', 'canplay', 'seeked', 'pause']) el.addEventListener(ev, () => { L.waiting = false; });
        el.muted = true;
      }
      this.layers.set(key, L);
    }
    return L;
  }

  audioEl(s) {
    let m = this.auds.get(s.id);
    if (m && m.url !== s.url) { this.drop(m); this.auds.delete(s.id); m = null; }
    if (!m) {
      const el = document.createElement('audio');
      el.preload = 'auto';
      el.src = s.url;
      m = { el, gain: null, unlocked: false, url: s.url, wanted: false };
      this.auds.set(s.id, m);
      if (this.ctx) this.connect(m);
    }
    return m;
  }

  drop(m) {
    try {
      if (m.el.pause) m.el.pause();
      m.el.removeAttribute('src');
      if (m.el.load) m.el.load();
      m.el.remove();
    } catch (_) {}
  }

  prune() {
    const keys = new Set(this.tl().map((s) => this.keyOf(s)));
    for (const [k, L] of this.layers) if (!keys.has(k)) { this.drop(L); this.layers.delete(k); }
    const sounds = this.p.sounds();
    const ids = new Set(sounds.map((s) => s.id));
    for (const [id, m] of this.auds) if (!ids.has(id)) { this.drop(m); this.auds.delete(id); }
    for (const id of [...this.nodes.keys()]) if (!ids.has(id)) this.stopNode(id);
    const urls = new Set(sounds.map((s) => s.url));
    for (const u of [...this.bufs.keys()]) if (!urls.has(u)) this.bufs.delete(u);
    for (const s of sounds) this.buffer(s.url); // Puffer schon mal laden
  }

  // ---------- Web Audio ----------

  ensureCtx() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { this.ctx = new AC(); } catch (_) { this.ctx = null; }
    return this.ctx;
  }

  connect(m) {
    if (m.gain || m.img || !this.ensureCtx()) return;
    try {
      const src = this.ctx.createMediaElementSource(m.el);
      const g = this.ctx.createGain();
      src.connect(g);
      g.connect(this.ctx.destination);
      m.gain = g;
    } catch (_) { /* dann eben ohne */ }
  }

  // Ton eines Video-Elements: normal über das Element, Web Audio nur wenn lauter/leiser nötig.
  setVideoGain(L, v, clipVol) {
    const needWA = clipVol > 1.001 || (!VOL_OK && clipVol > 0.001 && clipVol < 0.999);
    if (needWA && !L.gain && this.ctx && this.ctx.state === 'running') this.connect(L);
    if (L.gain) {
      if (Math.abs(L.gain.gain.value - v) > 0.002) L.gain.gain.value = v;
      if (L.el.muted !== (v <= 0.001)) L.el.muted = v <= 0.001;
    } else if (VOL_OK) {
      const vol = clamp(v, 0, 1);
      if (Math.abs(L.el.volume - vol) > 0.002) L.el.volume = vol;
      if (L.el.muted !== (v <= 0.001)) L.el.muted = v <= 0.001;
    } else {
      const mute = v < 0.5;
      if (L.el.muted !== mute) L.el.muted = mute;
    }
  }

  setElGain(m, v) {
    if (m.gain) { if (Math.abs(m.gain.gain.value - v) > 0.002) m.gain.gain.value = v; m.el.muted = false; }
    else { m.el.volume = clamp(v, 0, 1); m.el.muted = v <= 0.001; }
  }

  // Musik als Audiopuffer laden (einmal pro Datei)
  buffer(url) {
    let b = this.bufs.get(url);
    if (b) return b;
    b = { state: 'load', buf: null };
    this.bufs.set(url, b);
    (async () => {
      const ctx = this.ensureCtx();
      if (!ctx) throw new Error('kein Web Audio');
      const blob = await (await fetch(url)).blob();
      if (blob.size > BUFFER_MAX) throw new Error('zu groß');
      const data = await blob.arrayBuffer();
      const buf = await new Promise((res, rej) => {
        const p = ctx.decodeAudioData(data, res, rej);
        if (p && p.then) p.then(res, rej);
      });
      b.buf = buf; b.state = 'ok';
    })().catch(() => { b.state = 'fail'; });
    return b;
  }

  // Muss direkt in einem Tipp/Klick aufgerufen werden (iPhone-Regeln für Ton und Video).
  unlock() {
    const ctx = this.ensureCtx();
    if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
    if (ctx && !this.silent) {
      // ein stiller Ton schaltet Web Audio am iPhone frei
      try { const s = ctx.createBufferSource(); s.buffer = ctx.createBuffer(1, 1, 22050); s.connect(ctx.destination); s.start(0); this.silent = true; } catch (_) {}
    }
    for (const seg of this.tl()) this.layer(seg);
    for (const s of this.p.sounds()) { const b = this.buffer(s.url); if (b.state !== 'ok') this.audioEl(s); }
    for (const m of this.auds.values()) if (this.ctx) this.connect(m);
    let n = 0;
    for (const m of [...this.layers.values(), ...this.auds.values()]) {
      if (m.unlocked) continue;
      m.unlocked = true;
      n++;
      const wasMuted = m.el.muted;
      m.el.muted = true;
      const pr = m.el.play();
      const back = () => {
        m.el.muted = wasMuted;
        if (!m.wanted) { m.el.pause(); if (--n === 0 && !this.playing) this.render(this.T, true); }
      };
      if (pr) pr.then(back).catch(() => { m.unlocked = false; m.el.muted = wasMuted; });
      else back();
    }
  }

  // ---------- Springen ----------

  seekNow(L, t, fast) {
    if (fast && typeof L.el.fastSeek === 'function') L.el.fastSeek(t);
    else L.el.currentTime = t;
  }

  seekEl(L, t, fast = false) {
    if (L.img) return;
    if (L.el.seeking) { L.pending = { t, fast }; return; }
    if (Math.abs(L.el.currentTime - t) > 0.001) this.seekNow(L, t, fast);
  }

  srcTime(seg, T) {
    const c = seg.clip;
    if (isImage(c)) return 0;
    return clamp(c.start + (T - seg.t0) * (c.speed || 1), 0, c.end - 0.001);
  }

  // ---------- Darstellung zu Zeitpunkt T ----------

  render(T, hard, fast = false, tl = this.tl()) {
    const active = tl.filter((s) => T >= s.t0 - 1e-6 && T < s.t1 - 1e-6);
    if (!active.length && tl.length) active.push(tl[tl.length - 1]);
    const last = active[active.length - 1];
    const next = last ? tl[last.i + 1] : null;
    const pre = next && !active.includes(next) && next.t0 - T < 2 ? next : null;
    const main = active[0];
    const t = now();

    const used = new Set();
    let flash = 0, flashColor = '#000';
    for (const seg of active) {
      const L = this.layer(seg);
      if (used.has(L)) continue;
      used.add(L);
      L.wanted = this.playing;
      const c = seg.clip;
      const st = this.styleFor(seg, T - seg.t0);
      if (st.flash > flash) { flash = st.flash; flashColor = st.flashColor; }
      setStyle(L, 'visibility', 'visible');
      setStyle(L, 'objectFit', this.p.fit());
      setStyle(L, 'zIndex', String(st.z));
      setStyle(L, 'opacity', st.opacity >= 0.999 ? '1' : st.opacity.toFixed(3));
      setStyle(L, 'transform', st.transform);
      setStyle(L, 'clipPath', st.clip);
      setStyle(L, 'webkitClipPath', st.clip);
      setStyle(L, 'filter', st.filter);
      if (L.img) continue;
      const el = L.el;
      const sp = c.speed || 1;
      this.setVideoGain(L, (c.volume ?? 1) * st.audio, c.volume ?? 1);
      const want = this.srcTime(seg, T);
      let rate = sp;
      if (this.override && this.override.clip === c) {
        if (!el.paused) el.pause();
        this.seekEl(L, this.override.t, true);
      } else if (this.playing) {
        if (hard) { this.seekEl(L, want); L.drift = null; L.leadUsed = 0; }
        else if (!el.seeking && !el.paused && el.readyState >= 2) {
          // Abweichung zur Uhr: klein → Tempo minimal anpassen (unsichtbar), groß → einmal springen
          // Videozeit schwankt je nach Browser um ±1 Bild → geglättet messen, mit Totzone
          const d0 = (el.currentTime - want) / sp;
          // Startverzögerung lernen: 0,3 s nach dem Start nachsehen, wie weit das Video hinterherhinkt
          if (L.playAt && t - L.playAt > 300) {
            const lag = (L.leadUsed || 0) - d0;
            L.playAt = 0; L.leadUsed = 0;
            if (lag > -0.1 && lag < 0.4) this.startLag = clamp(this.startLag == null ? lag : this.startLag * 0.6 + lag * 0.4, 0, 0.3);
          }
          L.drift = L.drift == null || Math.abs(d0 - L.drift) > 0.3 ? d0 : L.drift * 0.85 + d0 * 0.15;
          const drift = L.drift;
          if (Math.abs(d0) > 0.5 && t - L.fixAt > 700) {
            L.fixAt = t; L.drift = null;
            if (seg === main) this.stats.seeksMain++; else this.stats.seeksSide++;
            this.seekEl(L, want + 0.05 * sp);
          } else if (Math.abs(drift) > 0.06 || (L.catching && Math.abs(drift) > 0.015)) {
            L.catching = true;
            rate = sp * clamp(1 - drift * 0.6, 0.93, 1.07);
          } else L.catching = false;
        }
        if (el.paused && !el.seeking) { L.playAt = t; el.play().catch(() => {}); }
      } else {
        if (!el.paused) el.pause();
        this.seekEl(L, want, fast);
      }
      if (Math.abs(el.playbackRate - rate) > 0.005) {
        try { el.playbackRate = rate; } catch (_) {}
        if (rate === sp) el.defaultPlaybackRate = sp;
      }
    }
    if (pre) {
      const L = this.layer(pre);
      if (!used.has(L)) {
        used.add(L);
        L.wanted = false;
        L.drift = null; L.catching = false;
        setStyle(L, 'visibility', 'hidden');
        if (!L.img) {
          if (!L.el.paused) L.el.pause();
          L.el.muted = true;
          // so weit vorspulen, wie das Video zum Starten braucht → läuft beim Schnitt gleich synchron
          const leadT = this.startLag == null ? 0.06 : this.startLag;
          const at = Math.min(pre.clip.start + leadT * (pre.clip.speed || 1), pre.clip.end - 0.05);
          L.leadUsed = (at - pre.clip.start) / (pre.clip.speed || 1);
          if (Math.abs(L.el.currentTime - at) > 0.03 && !L.el.seeking) this.seekEl(L, at);
        }
      }
    }
    for (const L of this.layers.values()) {
      if (used.has(L)) continue;
      L.wanted = false;
      L.drift = null; L.catching = false;
      setStyle(L, 'visibility', 'hidden');
      if (!L.img && !L.el.paused) L.el.pause();
    }
    const fo = flash.toFixed(3);
    if (this.flash.style.opacity !== fo) { this.flash.style.background = flashColor; this.flash.style.opacity = fo; }
    this.mainSeg = last;
    if (!this.playing) this.updatePoster();
    else if (this.posterSrc) this.hidePoster();
  }

  // Vorschaubild zeigen, solange das Video selbst noch kein Bild liefert (z. B. am iPhone vor dem ersten Tippen)
  updatePoster() {
    const seg = this.mainSeg;
    if (!seg || isImage(seg.clip)) { this.hidePoster(); return; }
    const L = this.layers.get(this.keyOf(seg));
    if (L && L.frame && L.el.readyState >= 2) { this.hidePoster(); return; }
    const src = this.p.thumb ? this.p.thumb(seg.clip, this.srcTime(seg, this.T)) : '';
    if (!src) { this.hidePoster(); return; }
    if (this.posterSrc !== src) { this.poster.src = src; this.posterSrc = src; }
    const st = this.styleFor(seg, this.T - seg.t0);
    this.poster.style.objectFit = this.p.fit();
    this.poster.style.filter = st.filter;
    this.poster.style.transform = st.transform;
    this.poster.style.visibility = 'visible';
  }
  hidePoster() {
    if (this.posterSrc) { this.poster.style.visibility = 'hidden'; this.posterSrc = ''; }
  }

  // Aussehen eines Clips zum lokalen Zeitpunkt (Filter, Zoom, Blenden, Übergänge)
  styleFor(seg, local) {
    const c = seg.clip;
    let opacity = 1, audio = 1, flash = 0, flashColor = '#000';
    const tf = [];
    let clip = 'none';
    if (c.motion === 'in' || c.motion === 'out') {
      const p = clamp(local / Math.max(0.01, seg.len), 0, 1);
      const z = c.motion === 'in' ? 1 + ZOOM_AMOUNT * p : 1 + ZOOM_AMOUNT * (1 - p);
      tf.push(`scale(${z.toFixed(4)})`);
    }
    const { fin, fout } = fadeDurations(seg);
    if (fin && local < fin) { const f = clamp(local / fin, 0, 1); opacity *= f; audio *= f; }
    if (fout && local > seg.len - fout) { const f = clamp((seg.len - local) / fout, 0, 1); opacity *= f; audio *= f; }
    if (seg.dIn > 0 && local < seg.dIn) {
      const p = clamp(local / seg.dIn, 0, 1);
      const type = seg.trIn.type;
      audio *= p;
      if (type === 'fade') opacity *= p;
      else if (type === 'black' || type === 'white') { if (p < 0.5) opacity = 0; flash = 1 - Math.abs(2 * p - 1); flashColor = type === 'white' ? '#fff' : '#000'; }
      else if (type === 'wipe') clip = `inset(0 0 0 ${((1 - p) * 100).toFixed(2)}%)`;
      else if (type === 'slide') tf.unshift(`translateX(${((1 - p) * 100).toFixed(2)}%)`);
      else if (type === 'circle') clip = `circle(${(p * 72).toFixed(2)}% at 50% 50%)`;
      else if (type === 'zoom') opacity *= p;
    }
    if (seg.dOut > 0 && local > seg.len - seg.dOut) {
      const p = clamp((local - (seg.len - seg.dOut)) / seg.dOut, 0, 1);
      const type = seg.trOut.type;
      audio *= 1 - p;
      if (type === 'black' || type === 'white') { if (p >= 0.5) opacity = 0; flash = Math.max(flash, 1 - Math.abs(2 * p - 1)); flashColor = type === 'white' ? '#fff' : '#000'; }
      else if (type === 'slide') tf.unshift(`translateX(${(-p * 100).toFixed(2)}%)`);
      else if (type === 'zoom') { tf.push(`scale(${(1 + p * 0.6).toFixed(4)})`); opacity *= 1 - p; }
    }
    const look = LOOKS.find((l) => l[0] === c.look);
    const f = [this.p.filter(c), look ? look[3] : ''].filter((x) => x && x !== 'none').join(' ');
    return {
      opacity, audio, flash, flashColor,
      transform: tf.join(' ') || 'none',
      clip,
      filter: f || 'none',
      z: String(seg.i + 1),
    };
  }

  // ---------- Position ----------

  seek(T) {
    const tl = this.tl();
    T = clamp(T, 0, this.total(tl));
    this.T = T;
    this.override = null;
    this.vt = { key: null, val: -1, at: 0 };
    this.render(T, true, false, tl);
    if (!this.playing) this.stopSounds();
    this.cb.onTime(T);
  }

  // Wischen über die Zeitleiste: schnell grob springen, beim Loslassen genau.
  scrub(T) {
    if (this.playing) this.pause();
    const tl = this.tl();
    T = clamp(T, 0, this.total(tl));
    this.T = T;
    this.override = null;
    this.scrubbing = true;
    this.render(T, true, true, tl);
    this.cb.onTime(T);
    clearTimeout(this.scrubTimer);
    this.scrubTimer = setTimeout(() => {
      this.scrubbing = false;
      if (!this.playing) this.render(this.T, true, false);
    }, 160);
  }

  // Zeigt ein bestimmtes Bild eines Clips (beim Ziehen der Griffe).
  showSource(clip, t) {
    const seg = this.tl().find((s) => s.clip === clip);
    if (!seg) return;
    this.override = { clip, t: clamp(t, 0, clip.end) };
    this.render(clamp(this.T, seg.t0, seg.t1 - 0.001), false, true);
  }

  refresh() { this.override = null; this.render(this.T, false); }

  // ---------- Abspielen ----------

  play(range) {
    if (!this.p.clips().length) return;
    this.unlock();
    const tl = this.tl();
    const total = this.total(tl);
    this.range = range ? { a: range.a, b: Math.min(range.b, total) } : { a: 0, b: total };
    this.playing = true;
    this.running = false;
    this.scrubbing = false;
    clearTimeout(this.scrubTimer);
    this.override = null;
    if (this.T < this.range.a - 0.01 || this.T >= this.range.b - 0.05) this.T = this.range.a;
    this.playT0 = this.T;
    this.vt = { key: null, val: -1, at: 0 };
    this.stall = 0;
    this.render(this.T, true, false, tl);
    this.cb.onTime(this.T);
    this.cb.onPlay(true);
    this.lastNow = now();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.tick());
  }

  pause() {
    const was = this.playing;
    this.playing = false;
    this.running = false;
    cancelAnimationFrame(this.raf);
    for (const L of this.layers.values()) { L.wanted = false; if (!L.img && !L.el.paused) L.el.pause(); }
    this.stopSounds();
    if (was) this.cb.onPlay(false);
  }

  // Uhr: folgt dem laufenden Haupt-Video. Liefert der Browser die Videozeit nur grob, wird dazwischen weitergerechnet.
  tick() {
    if (!this.playing) return;
    const t = now();
    const dtReal = (t - this.lastNow) / 1000;
    const dt = Math.min(0.25, dtReal);
    this.lastNow = t;
    this.stats.frames++;
    if (dtReal > this.stats.maxGap) this.stats.maxGap = dtReal;
    const tl = this.tl();
    const active = tl.filter((s) => this.T >= s.t0 - 1e-6 && this.T < s.t1 - 1e-6);
    const main = active[0];
    let T = this.T + dt;
    // Die Uhr läuft gleichmäßig (wie bei echten Playern). Videos werden in render() sanft angeglichen.
    // Angehalten wird nur, wenn das Haupt-Video wirklich lädt (oder am Anfang noch nicht gestartet ist).
    if (main && !isImage(main.clip)) {
      const L = this.layers.get(this.keyOf(main));
      const el = L && L.el;
      const atEnd = el && (el.ended || (!el.seeking && el.currentTime >= main.clip.end - 0.02));
      // am Anfang warten, bis sich das Bild wirklich bewegt (sonst läuft die Uhr dem Video davon)
      const notStarted = !!el && !this.running && (el.paused || el.currentTime <= this.srcTime(main, this.T) + 0.002);
      const loading = el && !atEnd && (el.seeking || el.readyState < 2 || L.waiting || notStarted);
      if (loading && this.stall < 3) {
        T = this.T;
        this.stall += dt;
        if (el.paused && !el.seeking) el.play().catch(() => {});
      } else this.stall = 0;
    }
    if (!this.running && T > this.playT0 + 0.0005) this.running = true;
    if (T >= this.range.b - 0.004) { this.end(); return; }
    this.T = T;
    this.render(T, false, false, tl);
    this.syncSounds(T, tl);
    this.cb.onTime(T);
    this.raf = requestAnimationFrame(() => this.tick());
  }

  end() {
    if (this.loop) {
      this.T = this.range.a;
      this.stopSounds();
      this.running = false;
      this.playT0 = this.T;
      this.vt = { key: null, val: -1, at: 0 };
      this.render(this.T, true);
      this.cb.onTime(this.T);
      this.lastNow = now();
      this.raf = requestAnimationFrame(() => this.tick());
      return;
    }
    const b = this.range.b;
    this.pause();
    this.seek(Math.max(this.range.a, b - 0.001));
  }

  // ---------- Sounds ----------

  stopNode(id) {
    const n = this.nodes.get(id);
    if (!n) return;
    try { n.src.stop(); } catch (_) {}
    try { n.src.disconnect(); n.gain.disconnect(); } catch (_) {}
    this.nodes.delete(id);
  }

  stopSounds() {
    for (const id of [...this.nodes.keys()]) this.stopNode(id);
    for (const m of this.auds.values()) { m.wanted = false; if (!m.el.paused) m.el.pause(); }
  }

  soundGain(s, T, len) {
    let g = s.volume;
    if (s.fade) {
      const d = Math.min(1.5, len / 3);
      const x = T - s.at;
      if (x < d) g *= x / d;
      else if (x > len - d) g *= Math.max(0, (len - x) / d);
    }
    return Math.max(0, g);
  }

  syncSounds(T, tl = this.tl()) {
    const total = this.total(tl);
    const ctx = this.ctx;
    for (const s of this.p.sounds()) {
      const len = Math.min(s.srcEnd - s.srcStart, total - s.at);
      const inside = this.playing && this.running && len > 0.05 && T >= s.at && T < s.at + len - 0.03;
      const want = s.srcStart + (T - s.at);
      const b = this.buffer(s.url);
      if (b.state === 'ok' && ctx && ctx.state === 'running') {
        const m = this.auds.get(s.id);
        if (m && !m.el.paused) m.el.pause();
        let n = this.nodes.get(s.id);
        if (!inside) { if (n) this.stopNode(s.id); continue; }
        if (n) {
          const pos = n.off0 + (ctx.currentTime - n.at0);
          if (Math.abs(pos - want) > 0.12) { this.stopNode(s.id); n = null; this.stats.soundRestarts++; }
        }
        if (!n) {
          const src = ctx.createBufferSource();
          src.buffer = b.buf;
          const gain = ctx.createGain();
          gain.gain.value = this.soundGain(s, T, len);
          src.connect(gain);
          gain.connect(ctx.destination);
          const off = clamp(want, 0, b.buf.duration - 0.01);
          src.start(0, off, Math.max(0.01, s.srcEnd - off));
          n = { src, gain, off0: off, at0: ctx.currentTime };
          this.nodes.set(s.id, n);
        } else {
          const g = this.soundGain(s, T, len);
          if (Math.abs(n.gain.gain.value - g) > 0.002) n.gain.gain.value = g;
        }
        continue;
      }
      // Ersatz: <audio>-Element
      if (this.nodes.has(s.id)) this.stopNode(s.id);
      const m = this.audioEl(s);
      m.wanted = inside;
      if (!inside) { if (!m.el.paused) m.el.pause(); continue; }
      if (m.el.paused) { m.el.currentTime = want; m.el.play().catch(() => {}); }
      else if (Math.abs(m.el.currentTime - want) > 0.3) { m.el.currentTime = want; this.stats.soundRestarts++; }
      this.setElGain(m, this.soundGain(s, T, len));
    }
  }
}
