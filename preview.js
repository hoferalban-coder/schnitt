// preview.js – spielt das ganze Projekt (alle Clips + Sounds) so ab, wie es exportiert wird.
// Ein <video> pro Videodatei, ein <audio> pro Sound. Lautstärke über Web Audio (auch am iPhone).

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

export class Preview {
  /**
   * box: Element, in das die Video-Elemente gelegt werden
   * p: { segments(), sounds(), total(), fit(), filter(clip) }
   * cb: { onTime(T), onPlay(bool) }
   */
  constructor(box, p, cb) {
    this.box = box; this.p = p; this.cb = cb;
    this.vids = new Map();   // url -> media
    this.auds = new Map();   // sound.id -> media
    this.T = 0;
    this.playing = false;
    this.loop = false;
    this.range = null;
    this.cur = null;         // aktuelles Segment {clip, t0, t1}
    this.ctx = null;
    this.raf = 0;
  }

  // ---------- Medien-Elemente ----------

  video(url) {
    let m = this.vids.get(url);
    if (!m) {
      const el = document.createElement('video');
      el.playsInline = true;
      el.setAttribute('playsinline', '');
      el.preload = 'auto';
      el.src = url;
      el.className = 'pv';
      this.box.append(el);
      m = { el, gain: null, unlocked: false, pending: null };
      el.addEventListener('seeked', () => {
        if (m.pending != null) { const t = m.pending; m.pending = null; el.currentTime = t; }
      });
      this.vids.set(url, m);
      if (this.ctx) this.connect(m);
      this.setGain(m, 0);
    }
    return m;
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
    try { m.el.pause(); m.el.removeAttribute('src'); m.el.load(); m.el.remove(); } catch (_) {}
  }

  // Nicht mehr benutzte Elemente entfernen
  prune() {
    const urls = new Set(this.p.segments().map((s) => s.clip.url));
    for (const [url, m] of this.vids) if (!urls.has(url)) { this.drop(m); this.vids.delete(url); }
    const ids = new Set(this.p.sounds().map((s) => s.id));
    for (const [id, m] of this.auds) if (!ids.has(id)) { this.drop(m); this.auds.delete(id); }
  }

  connect(m) {
    if (m.gain || !this.ctx) return;
    try {
      const src = this.ctx.createMediaElementSource(m.el);
      const g = this.ctx.createGain();
      src.connect(g);
      g.connect(this.ctx.destination);
      m.gain = g;
    } catch (_) { /* Fallback: el.volume */ }
  }

  setGain(m, v) {
    if (m.gain) { m.gain.gain.value = v; m.el.muted = false; }
    else { m.el.volume = clamp(v, 0, 1); m.el.muted = v <= 0.001; }
  }

  // Muss direkt in einem Tipp/Klick aufgerufen werden (iPhone-Regeln für Ton).
  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        try {
          this.ctx = new AC();
          for (const m of this.vids.values()) this.connect(m);
          for (const m of this.auds.values()) this.connect(m);
        } catch (_) { this.ctx = null; }
      }
    }
    if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    for (const s of this.p.sounds()) this.audio(s);
    for (const m of [...this.vids.values(), ...this.auds.values()]) {
      if (m.unlocked) continue;
      m.unlocked = true;
      const active = this.cur && this.vids.get(this.cur.clip.url) === m;
      if (active) continue;
      this.setGain(m, 0);
      const pr = m.el.play();
      if (pr) pr.then(() => { if (!(this.cur && this.vids.get(this.cur.clip.url) === m && this.playing)) m.el.pause(); })
        .catch(() => { m.unlocked = false; });
    }
  }

  // ---------- Position ----------

  segAt(T) {
    const segs = this.p.segments();
    if (!segs.length) return null;
    for (const s of segs) if (T < s.t1 - 1e-6) return s;
    return segs[segs.length - 1];
  }

  activate(seg) {
    const m = this.video(seg.clip.url);
    for (const x of this.vids.values()) {
      const on = x === m;
      x.el.classList.toggle('on', on);
      if (!on) { if (!x.el.paused) x.el.pause(); this.setGain(x, 0); }
    }
    m.el.style.objectFit = this.p.fit();
    m.el.style.filter = this.p.filter(seg.clip);
    const sp = seg.clip.speed || 1;
    if (m.el.playbackRate !== sp) { m.el.defaultPlaybackRate = sp; m.el.playbackRate = sp; }
    this.setGain(m, seg.clip.volume);
    this.cur = seg;
    return m;
  }

  seekEl(m, t) {
    if (m.el.seeking) { m.pending = t; return; }
    if (Math.abs(m.el.currentTime - t) > 0.001) m.el.currentTime = t;
  }

  seek(T) {
    const total = this.p.total();
    T = clamp(T, 0, total);
    this.T = T;
    const seg = this.segAt(T);
    if (!seg) { this.cur = null; this.syncSounds(T); this.cb.onTime(T); return; }
    const m = this.activate(seg);
    const src = Math.min(seg.clip.start + (T - seg.t0) * (seg.clip.speed || 1), seg.clip.end - 0.001);
    this.seekEl(m, src);
    if (this.playing && m.el.paused) m.el.play().catch(() => {});
    this.syncSounds(T);
    this.cb.onTime(T);
  }

  // Zeigt ein bestimmtes Bild eines Clips (beim Ziehen der Griffe), ohne die Position zu ändern.
  showSource(clip, t) {
    const seg = this.p.segments().find((s) => s.clip === clip);
    if (!seg) return;
    const m = this.activate(seg);
    this.seekEl(m, clamp(t, 0, clip.end));
  }

  // Einstellungen (Lautstärke, Filter, Tempo) neu anwenden
  refresh() {
    if (!this.cur) { this.seek(this.T); return; }
    const seg = this.p.segments().find((s) => s.clip === this.cur.clip);
    if (!seg) { this.seek(this.T); return; }
    if (this.playing) this.activate(seg); else this.seek(this.T);
  }

  // ---------- Abspielen ----------

  play(range) {
    if (!this.p.segments().length) return;
    this.unlock();
    const total = this.p.total();
    this.range = range ? { a: range.a, b: Math.min(range.b, total) } : { a: 0, b: total };
    this.playing = true;
    if (this.T < this.range.a - 0.01 || this.T >= this.range.b - 0.05) this.seek(this.range.a);
    else this.seek(this.T);
    const m = this.vids.get(this.cur.clip.url);
    m.el.play().catch(() => this.pause());
    this.cb.onPlay(true);
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.tick());
  }

  pause() {
    const was = this.playing;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    for (const m of this.vids.values()) if (!m.el.paused) m.el.pause();
    for (const m of this.auds.values()) if (!m.el.paused) m.el.pause();
    if (was) this.cb.onPlay(false);
  }

  tick() {
    if (!this.playing || !this.cur) return;
    const seg = this.cur;
    const c = seg.clip;
    const sp = c.speed || 1;
    const m = this.vids.get(c.url);
    let T = seg.t0 + Math.max(0, m.el.currentTime - c.start) / sp;
    T = Math.min(T, seg.t1);
    if (m.el.ended || m.el.currentTime >= c.end - 0.02 || T >= seg.t1 - 0.004) {
      const segs = this.p.segments();
      const i = segs.findIndex((s) => s.clip === c);
      const next = segs[i + 1];
      if (next && next.t0 < this.range.b - 0.01) {
        const nm = this.activate(next);
        if (nm !== m || Math.abs(nm.el.currentTime - next.clip.start) > 0.08) this.seekEl(nm, next.clip.start);
        if (nm.el.paused) nm.el.play().catch(() => {});
        T = next.t0;
      } else { this.end(); return; }
    }
    if (T >= this.range.b) { this.end(); return; }
    this.T = T;
    this.syncSounds(T);
    this.cb.onTime(T);
    this.raf = requestAnimationFrame(() => this.tick());
  }

  end() {
    if (this.loop) {
      this.seek(this.range.a);
      this.raf = requestAnimationFrame(() => this.tick());
      return;
    }
    const b = this.range.b;
    this.pause();
    this.seek(b);
  }

  syncSounds(T) {
    const total = this.p.total();
    for (const s of this.p.sounds()) {
      const m = this.audio(s);
      const len = Math.min(s.srcEnd - s.srcStart, total - s.at);
      const inside = this.playing && len > 0.05 && T >= s.at && T < s.at + len - 0.03;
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
