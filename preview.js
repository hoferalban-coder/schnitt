// preview.js – spielt das ganze Projekt (Clips, Fotos, Übergänge, Effekte, Sounds) so ab, wie es exportiert wird.
// Pro Clip eine Ebene (<video> oder <img>); bei Übergängen sind zwei Ebenen gleichzeitig sichtbar.
// Lautstärke über Web Audio (funktioniert auch am iPhone).

import { timeline, isImage, LOOKS, ZOOM_AMOUNT, fadeDurations } from './engine.js?v=3';

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

export class Preview {
  /**
   * box: Element für die Ebenen
   * p: { clips(), sounds(), fit(), filter(clip) }
   * cb: { onTime(T), onPlay(bool) }
   */
  constructor(box, p, cb) {
    this.box = box; this.p = p; this.cb = cb;
    this.layers = new Map(); // key -> layer
    this.auds = new Map();   // sound.id -> media
    this.T = 0;
    this.playing = false;
    this.loop = false;
    this.range = null;
    this.ctx = null;
    this.raf = 0;
    this.lastNow = 0;
    this.stall = 0;
    this.override = null;    // {clip, t}: Bild beim Ziehen der Griffe
    this.flash = document.createElement('div');
    this.flash.className = 'pv-flash';
    box.append(this.flash);
  }

  tl() { return timeline(this.p.clips()); }
  total() { const t = this.tl(); return t.length ? t[t.length - 1].t1 : 0; }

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
        el.preload = 'auto';
      }
      el.src = seg.clip.url;
      this.box.insertBefore(el, this.flash);
      L = { key, el, img, gain: null, unlocked: img, pending: null, seg: null };
      if (!img) {
        el.addEventListener('seeked', () => {
          if (L.pending != null) { const t = L.pending; L.pending = null; el.currentTime = t; }
        });
        if (this.ctx) this.connect(L);
        this.setGain(L, 0);
      }
      this.layers.set(key, L);
    }
    return L;
  }

  audio(s) {
    let m = this.auds.get(s.id);
    if (m && m.url !== s.url) { this.drop(m); this.auds.delete(s.id); m = null; }
    if (!m) {
      const el = document.createElement('audio');
      el.preload = 'auto';
      el.src = s.url;
      m = { el, gain: null, unlocked: false, url: s.url };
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
    const ids = new Set(this.p.sounds().map((s) => s.id));
    for (const [id, m] of this.auds) if (!ids.has(id)) { this.drop(m); this.auds.delete(id); }
  }

  connect(m) {
    if (m.gain || !this.ctx || m.img) return;
    try {
      const src = this.ctx.createMediaElementSource(m.el);
      const g = this.ctx.createGain();
      src.connect(g);
      g.connect(this.ctx.destination);
      m.gain = g;
    } catch (_) { /* Fallback: el.volume */ }
  }

  setGain(m, v) {
    if (m.img) return;
    if (m.gain) { if (Math.abs(m.gain.gain.value - v) > 0.001) m.gain.gain.value = v; m.el.muted = false; }
    else { m.el.volume = clamp(v, 0, 1); m.el.muted = v <= 0.001; }
  }

  // Muss direkt in einem Tipp/Klick aufgerufen werden (iPhone-Regeln für Ton und Video).
  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        try {
          this.ctx = new AC();
          for (const L of this.layers.values()) this.connect(L);
          for (const m of this.auds.values()) this.connect(m);
        } catch (_) { this.ctx = null; }
      }
    }
    if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    for (const seg of this.tl()) this.layer(seg);
    for (const s of this.p.sounds()) this.audio(s);
    for (const m of [...this.layers.values(), ...this.auds.values()]) {
      if (m.unlocked) continue;
      m.unlocked = true;
      this.setGain(m, 0);
      const pr = m.el.play();
      if (pr) pr.then(() => { if (!m.wanted) m.el.pause(); }).catch(() => { m.unlocked = false; });
    }
  }

  // ---------- Darstellung zu Zeitpunkt T ----------

  seekEl(L, t) {
    if (L.img) return;
    if (L.el.seeking) { L.pending = t; return; }
    if (Math.abs(L.el.currentTime - t) > 0.001) L.el.currentTime = t;
  }

  srcTime(seg, T) {
    const c = seg.clip;
    if (isImage(c)) return 0;
    return clamp(c.start + (T - seg.t0) * (c.speed || 1), 0, c.end - 0.001);
  }

  render(T, hard) {
    const tl = this.tl();
    const active = tl.filter((s) => T >= s.t0 - 1e-6 && T < s.t1 - 1e-6);
    if (!active.length && tl.length) active.push(tl[tl.length - 1]);
    // nächsten Clip vorbereiten (gleich an der richtigen Stelle)
    const last = active[active.length - 1];
    const next = last ? tl[last.i + 1] : null;
    const pre = next && !active.includes(next) && next.t0 - T < 1.5 ? next : null;

    const used = new Set();
    let flash = 0, flashColor = '#000';
    active.forEach((seg) => {
      const L = this.layer(seg);
      used.add(L);
      L.seg = seg;
      L.wanted = this.playing;
      const c = seg.clip;
      const local = T - seg.t0;
      const st = this.styleFor(seg, local, active);
      if (st.flash > flash) { flash = st.flash; flashColor = st.flashColor; }
      const el = L.el;
      el.style.display = 'block';
      el.style.objectFit = this.p.fit();
      el.style.zIndex = String(st.z);
      el.style.opacity = st.opacity.toFixed(3);
      el.style.transform = st.transform;
      el.style.clipPath = st.clip;
      el.style.webkitClipPath = st.clip;
      el.style.filter = st.filter;
      if (!L.img) {
        const sp = c.speed || 1;
        if (el.playbackRate !== sp) { el.defaultPlaybackRate = sp; el.playbackRate = sp; }
        this.setGain(L, (c.volume ?? 1) * st.audio);
        const want = this.srcTime(seg, T);
        if (this.override && this.override.clip === c) { this.seekEl(L, this.override.t); if (!el.paused) el.pause(); }
        else if (this.playing) {
          if (el.paused) { this.seekEl(L, want); el.play().catch(() => {}); }
          else if (hard || (!el.seeking && Math.abs(el.currentTime - want) > 0.3 * sp)) this.seekEl(L, want);
        } else {
          if (!el.paused) el.pause();
          this.seekEl(L, want);
        }
      }
    });
    if (pre) {
      const L = this.layer(pre);
      if (!used.has(L)) {
        used.add(L);
        L.wanted = false;
        L.el.style.display = 'none';
        if (!L.img) {
          if (!L.el.paused) L.el.pause();
          this.setGain(L, 0);
          if (Math.abs(L.el.currentTime - pre.clip.start) > 0.05) this.seekEl(L, pre.clip.start);
        }
      }
    }
    for (const L of this.layers.values()) {
      if (used.has(L)) continue;
      L.wanted = false;
      L.el.style.display = 'none';
      if (!L.img) { if (!L.el.paused) L.el.pause(); this.setGain(L, 0); }
    }
    this.flash.style.background = flashColor;
    this.flash.style.opacity = flash.toFixed(3);
  }

  // Aussehen eines Clips zum lokalen Zeitpunkt (Filter, Zoom, Blenden, Übergänge)
  styleFor(seg, local, active) {
    const c = seg.clip;
    let opacity = 1, audio = 1, flash = 0, flashColor = '#000';
    const tf = [];
    let clip = 'none';
    // Zoom-Effekt
    if (c.motion === 'in' || c.motion === 'out') {
      const p = clamp(local / Math.max(0.01, seg.len), 0, 1);
      const z = c.motion === 'in' ? 1 + ZOOM_AMOUNT * p : 1 + ZOOM_AMOUNT * (1 - p);
      tf.push(`scale(${z.toFixed(4)})`);
    }
    // Ein-/Ausblenden aus Schwarz
    const { fin, fout } = fadeDurations(seg);
    if (fin && local < fin) { const f = local / fin; opacity *= f; audio *= f; }
    if (fout && local > seg.len - fout) { const f = clamp((seg.len - local) / fout, 0, 1); opacity *= f; audio *= f; }
    // Übergang hinein (dieser Clip ist der neue)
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
    // Übergang hinaus (dieser Clip ist der alte)
    if (seg.dOut > 0 && local > seg.len - seg.dOut) {
      const p = clamp((local - (seg.len - seg.dOut)) / seg.dOut, 0, 1);
      const type = seg.trOut.type;
      audio *= 1 - p;
      if (type === 'black' || type === 'white') { if (p >= 0.5) opacity = 0; flash = Math.max(flash, 1 - Math.abs(2 * p - 1)); flashColor = type === 'white' ? '#fff' : '#000'; }
      else if (type === 'slide') tf.unshift(`translateX(${(-p * 100).toFixed(2)}%)`);
      else if (type === 'zoom') { tf.push(`scale(${(1 + p * 0.6).toFixed(4)})`); opacity *= 1 - p; }
    }
    // Filter
    const look = LOOKS.find((l) => l[0] === c.look);
    const f = [this.p.filter(c), look ? look[3] : ''].filter((x) => x && x !== 'none').join(' ');
    return {
      opacity, audio, flash, flashColor,
      transform: tf.join(' ') || 'none',
      clip,
      filter: f || 'none',
      z: seg.i + 1,
    };
  }

  // ---------- Position ----------

  seek(T) {
    const total = this.total();
    T = clamp(T, 0, total);
    this.T = T;
    this.override = null;
    this.render(T, true);
    this.syncSounds(T);
    this.cb.onTime(T);
  }

  // Zeigt ein bestimmtes Bild eines Clips (beim Ziehen der Griffe).
  showSource(clip, t) {
    const seg = this.tl().find((s) => s.clip === clip);
    if (!seg) return;
    this.override = { clip, t: clamp(t, 0, clip.end) };
    this.render(clamp(this.T, seg.t0, seg.t1 - 0.001));
  }

  refresh() { this.override = null; this.render(this.T, false); }

  // ---------- Abspielen ----------

  play(range) {
    if (!this.p.clips().length) return;
    this.unlock();
    const total = this.total();
    this.range = range ? { a: range.a, b: Math.min(range.b, total) } : { a: 0, b: total };
    this.playing = true;
    this.override = null;
    if (this.T < this.range.a - 0.01 || this.T >= this.range.b - 0.05) this.T = this.range.a;
    this.render(this.T, true);
    this.syncSounds(this.T);
    this.cb.onTime(this.T);
    this.cb.onPlay(true);
    this.lastNow = performance.now();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.tick());
  }

  pause() {
    const was = this.playing;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    for (const L of this.layers.values()) { L.wanted = false; if (!L.img && !L.el.paused) L.el.pause(); }
    for (const m of this.auds.values()) if (!m.el.paused) m.el.pause();
    if (was) this.cb.onPlay(false);
  }

  // Uhr: folgt dem laufenden Video (damit Bild und Zeit zusammenpassen), sonst der echten Zeit.
  tick() {
    if (!this.playing) return;
    const now = performance.now();
    const dt = Math.min(0.25, (now - this.lastNow) / 1000);
    this.lastNow = now;
    const tl = this.tl();
    const active = tl.filter((s) => this.T >= s.t0 - 1e-6 && this.T < s.t1 - 1e-6);
    let T = this.T + dt;
    const main = active[0];
    if (main && !isImage(main.clip)) {
      const L = this.layers.get(this.keyOf(main));
      const el = L && L.el;
      if (el && !el.paused && !el.seeking && el.readyState >= 2) {
        const vt = main.t0 + (el.currentTime - main.clip.start) / (main.clip.speed || 1);
        if (vt >= this.T - 0.05 && vt <= this.T + 0.5) T = Math.max(this.T, vt);
        if (el.ended) T = Math.max(T, main.t1);
      } else if (el && (el.seeking || el.readyState < 2) && this.stall < 1.5) {
        T = this.T; // kurz warten, bis das Video bereit ist
        this.stall += dt;
      }
    }
    if (T > this.T) this.stall = 0;
    if (T >= this.range.b - 0.004) { this.end(); return; }
    this.T = T;
    this.render(T, false);
    this.syncSounds(T);
    this.cb.onTime(T);
    this.raf = requestAnimationFrame(() => this.tick());
  }

  end() {
    if (this.loop) {
      this.T = this.range.a;
      this.render(this.T, true);
      this.syncSounds(this.T);
      this.cb.onTime(this.T);
      this.lastNow = performance.now();
      this.raf = requestAnimationFrame(() => this.tick());
      return;
    }
    const b = this.range.b;
    this.pause();
    this.seek(Math.max(this.range.a, b - 0.001));
  }

  syncSounds(T) {
    const total = this.total();
    for (const s of this.p.sounds()) {
      const m = this.audio(s);
      const len = Math.min(s.srcEnd - s.srcStart, total - s.at);
      const inside = this.playing && len > 0.05 && T >= s.at && T < s.at + len - 0.03;
      m.wanted = inside;
      if (!inside) { if (!m.el.paused) m.el.pause(); continue; }
      const want = s.srcStart + (T - s.at);
      if (m.el.paused) { m.el.currentTime = want; m.el.play().catch(() => {}); }
      else if (Math.abs(m.el.currentTime - want) > 0.25) m.el.currentTime = want;
      let g = s.volume;
      if (s.fade) {
        const d = Math.min(1.5, len / 3);
        const x = T - s.at;
        if (x < d) g *= x / d;
        else if (x > len - d) g *= Math.max(0, (len - x) / d);
      }
      this.setGain(m, g);
    }
  }
}
