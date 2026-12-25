'use strict';
// The frame grid: one tile per frame (or a few frames per tile for very long renders).
// Queued tiles are dim. The frame a PC is rendering right now carries amber bucket corners that glide
// along. A finished frame flies in from the PC that rendered it and lands in that PC's colour.
// Tiles at rest are painted once into a still picture; only tiles that move are drawn per frame.

(function () {
  const { Ticker, Flights, brackets, glow, rgba, mix, easeOut, backOut, clamp01 } = window.FG;
  const S_QUEUED = 0;
  const S_RUNNING = 1;
  const S_DONE = 2;
  const S_FAILED = 3;
  const S_CANCELLED = 4;
  const CODES = { queued: S_QUEUED, running: S_RUNNING, done: S_DONE, failed: S_FAILED, cancelled: S_CANCELLED };

  const AMBER = '#ffc14d';
  const FAIL = '#ff5d6e';
  const LAND_MS = 760;
  const FAIL_MS = 520;
  const WAVE_MS = 1700;
  const PAD = 6; // room around the tiles for glow and corners
  const MAX_FLY = 26; // per update; more than that arrives without a flight

  /** Turn a job from the manager into per-frame state. */
  function frameData(job) {
    const known = job.start != null;
    const tasks = [...(job.tasks || [])].sort((a, b) => a.seq - b.seq);
    if (!known) {
      // Project range: we only know how many frames are done so far.
      const tiles = [];
      for (const t of tasks) {
        const n = t.st === 'done' || t.st === 'running' ? t.fd || 0 : 0;
        for (let i = 0; i < n; i += 1) tiles.push({ s: S_DONE, w: t.w });
        if (t.st === 'running') tiles.push({ s: S_RUNNING, w: t.w, active: t.id });
        if (t.st === 'queued') tiles.push({ s: S_QUEUED });
        if (t.st === 'failed') tiles.push({ s: S_FAILED, w: t.w });
      }
      if (!tiles.length) tiles.push({ s: S_QUEUED });
      const active = new Map();
      tiles.forEach((tile, i) => { if (tile.active) active.set(tile.active, i); });
      return { total: tiles.length, start: 1, states: Uint8Array.from(tiles, (x) => x.s), nodes: tiles.map((x) => x.w || null), active, known };
    }
    const total = job.end - job.start + 1;
    const states = new Uint8Array(total);
    const nodes = new Array(total).fill(null);
    const active = new Map(); // task id -> frame index it renders right now
    for (const t of tasks) {
      if (t.s == null) continue;
      const from = Math.max(0, t.s - job.start);
      const to = Math.min(total - 1, t.e - job.start);
      const doneTo = t.s - job.start + (t.fd || 0);
      for (let i = from; i <= to; i += 1) {
        if (t.st === 'running') {
          states[i] = i < doneTo ? S_DONE : S_RUNNING;
          nodes[i] = t.w;
        } else {
          states[i] = CODES[t.st] ?? S_QUEUED;
          nodes[i] = t.st === 'done' || t.st === 'failed' ? t.w : null;
        }
      }
      if (t.st === 'running' && doneTo >= 0 && doneTo <= to) active.set(t.id || `${t.w}`, doneTo);
    }
    return { total, start: job.start, states, nodes, active, known };
  }

  /** Several frames in one tile: the tile is done when all of its frames are. */
  function bin(data, step) {
    if (step === 1) return { ...data, n: data.total, step };
    const n = Math.ceil(data.total / step);
    const states = new Uint8Array(n);
    const nodes = new Array(n).fill(null);
    for (let k = 0; k < n; k += 1) {
      const count = [0, 0, 0, 0, 0];
      const end = Math.min(data.total, (k + 1) * step);
      for (let i = k * step; i < end; i += 1) {
        count[data.states[i]] += 1;
        if (data.nodes[i] && data.states[i] !== S_RUNNING) nodes[k] = data.nodes[i];
      }
      const all = end - k * step;
      if (count[S_FAILED]) states[k] = S_FAILED;
      else if (count[S_DONE] === all) states[k] = S_DONE;
      else if (count[S_RUNNING] || count[S_DONE]) states[k] = S_RUNNING;
      else states[k] = count[S_CANCELLED] ? S_CANCELLED : S_QUEUED;
    }
    const active = new Map([...data.active].map(([id, i]) => [id, Math.floor(i / step)]));
    return { ...data, states, nodes, active, n, step };
  }

  class FrameGridView {
    /** @param {{ mini?: boolean, maxHeight?: number, colorFor?: Function, sourceFor?: Function }} options sourceFor(node) -> screen spot of that PC, or null */
    constructor(canvas, { mini = false, maxHeight = 72, colorFor, sourceFor } = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.still = document.createElement('canvas');
      this.mini = mini;
      this.pad = mini ? 0 : PAD;
      this.maxHeight = maxHeight;
      this.colorFor = colorFor || (() => '#4fd1a5');
      this.sourceFor = sourceFor || (() => null);
      this.data = null; // per frame
      this.tiles = null; // per tile
      this.landing = new Map(); // tile -> time it lights up
      this.waiting = new Map(); // tile -> latest time its flight may take
      this.failing = new Map();
      this.cursors = new Map(); // task -> where its bucket corners are
      this.waveAt = 0;
      this.waveFrom = 0;
      this.status = null;
      this.geo = null;
      this.width = 0;
      this.tick = (t, dt) => this.draw(t, dt);
      if (!mini) this.attachHover();
      this.ro = new ResizeObserver(() => {
        if (this.data && Math.abs(this.canvas.clientWidth - this.width) > 1) this.refresh();
      });
      this.ro.observe(canvas);
    }

    set(job, { animate = true } = {}) {
      const data = frameData(job);
      const now = performance.now();
      const before = this.tiles;
      const wasStatus = this.status;
      this.data = data;
      this.status = job.status;
      this.measure();
      const tiles = this.tiles;
      const moving = animate && !Ticker.reduce && !document.hidden && before;
      if (moving && before.n <= tiles.n && before.step === tiles.step) {
        const fresh = [];
        for (let i = 0; i < tiles.n; i += 1) {
          const was = i < before.n ? before.states[i] : S_QUEUED;
          if (tiles.states[i] === S_DONE && was !== S_DONE) fresh.push(i);
          if (tiles.states[i] === S_FAILED && was !== S_FAILED) this.failing.set(i, now + Math.random() * 160);
        }
        // Progress arrives in bursts every 2 seconds: spread them so frames come home one by one.
        const gap = Math.min(110, 1500 / Math.max(1, fresh.length));
        fresh.forEach((i, k) => {
          const delay = k * gap;
          const spot = k < MAX_FLY ? this.sourceFor(tiles.nodes[i]) : null;
          const flying = spot && this.visible(i) && Flights.launch({
            from: { ...spot, y: spot.y + (Math.random() - 0.5) * 14 },
            to: () => this.spot(i),
            color: this.colorFor(tiles.nodes[i]),
            delay,
            onLand: () => this.land(i),
          });
          if (flying) this.waiting.set(i, now + delay + 1600);
          else this.landing.set(i, now + delay);
        });
        // A PC takes a new chunk: its bucket travels from the grid to the PC.
        for (const [id, i] of tiles.active) {
          if (before.active.has(id) || !this.visible(i)) continue;
          const spot = this.sourceFor(tiles.nodes[i]);
          const here = this.spot(i);
          if (spot && here) Flights.launch({ from: here, to: () => ({ ...spot, s: 13 }), color: AMBER, kind: 'claim' });
        }
        if (wasStatus && wasStatus !== 'done' && job.status === 'done') {
          this.waveFrom = fresh.length ? fresh[fresh.length - 1] : tiles.n - 1;
          this.waveAt = now + (fresh.length ? fresh.length * gap + 900 : 0);
        }
      } else {
        this.landing.clear();
        this.waiting.clear();
        this.failing.clear();
        this.waveAt = 0;
      }
      for (const m of [this.landing, this.waiting]) for (const i of m.keys()) if (i >= tiles.n || tiles.states[i] !== S_DONE) m.delete(i);
      for (const id of this.cursors.keys()) if (!tiles.active.has(id)) this.cursors.delete(id);
      this.paintStill();
      this.draw(now, 16);
      if (this.busy(now)) Ticker.add(this.tick);
    }

    refresh() {
      this.landing.clear();
      this.waiting.clear();
      this.cursors.clear();
      this.measure();
      this.paintStill();
      this.draw(performance.now(), 16);
    }

    land(i) {
      if (!this.waiting.delete(i)) return;
      this.landing.set(i, performance.now());
      Ticker.add(this.tick);
    }

    busy(t) {
      if (Ticker.reduce || !this.canvas.isConnected) return false;
      if (this.landing.size || this.waiting.size || this.failing.size) return 'fast';
      if (this.waveAt && t < this.waveAt + WAVE_MS) return 'fast';
      for (const c of this.cursors.values()) if (Math.abs(c.x - c.tx) + Math.abs(c.y - c.ty) > 0.4) return 'fast';
      return this.tiles.active.size ? 'slow' : false;
    }

    // ---------------- geometry ----------------
    layout() {
      const W = Math.max(40, this.canvas.clientWidth - this.pad * 2);
      const total = this.data.total;
      if (this.mini) {
        const step = Math.max(1, Math.ceil(total / Math.floor(W / 2)));
        const cols = Math.ceil(total / step);
        const gap = cols > 100 ? 0 : 1;
        return { W, H: 10, cell: (W - gap * (cols - 1)) / cols, cellH: 10, gap, cols, rows: 1, step };
      }
      let cell;
      let gap = 2;
      let cols;
      let rows;
      let step = 1;
      for (cell = 15; cell >= 5; cell -= 1) {
        if (cell < 7) gap = 1;
        cols = Math.max(1, Math.floor((W + gap) / (cell + gap)));
        rows = Math.ceil(total / cols);
        if (rows * (cell + gap) - gap <= this.maxHeight) break;
      }
      if (cell < 5) {
        cell = 5;
        const maxRows = Math.max(1, Math.floor((this.maxHeight + gap) / (cell + gap)));
        step = Math.ceil(total / (cols * maxRows));
        rows = Math.ceil(Math.ceil(total / step) / cols);
      }
      // a single row fills the width
      if (rows === 1) cell = Math.min(28, (W - gap * (total - 1)) / total);
      return { W, H: Math.max(cell, rows * (cell + gap) - gap), cell, cellH: cell, gap, cols, rows, step };
    }

    measure() {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      this.width = this.canvas.clientWidth;
      const g = this.layout();
      this.geo = g;
      this.tiles = bin(this.data, g.step);
      const w = Math.round((g.W + this.pad * 2) * dpr);
      const h = Math.round((Math.ceil(g.H) + this.pad * 2) * dpr);
      this.dpr = dpr;
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.style.height = `${Math.ceil(g.H) + this.pad * 2}px`;
        for (const c of [this.canvas, this.still]) {
          c.width = w;
          c.height = h;
        }
      }
    }

    pos(i) {
      const g = this.geo;
      return [this.pad + (i % g.cols) * (g.cell + g.gap), this.pad + Math.floor(i / g.cols) * (g.cellH + g.gap)];
    }

    /** Centre and size of a tile on the screen. */
    spot(i) {
      if (!this.canvas.isConnected || i >= this.tiles.n) return null;
      const r = this.canvas.getBoundingClientRect();
      const [x, y] = this.pos(i);
      return { x: r.left + x + this.geo.cell / 2, y: r.top + y + this.geo.cellH / 2, s: this.geo.cell };
    }

    visible(i) {
      const view = this.canvas.closest('.view');
      const s = this.spot(i);
      if (!view || !s) return false;
      const r = view.getBoundingClientRect();
      return s.y > r.top && s.y < r.bottom;
    }

    // ---------------- drawing ----------------
    tileFill(i) {
      const s = this.tiles.states[i];
      if (s === S_DONE) return this.waiting.has(i) || this.landing.has(i) ? 'rgba(255,193,77,.16)' : this.colorFor(this.tiles.nodes[i]);
      if (s === S_RUNNING) return 'rgba(255,193,77,.11)';
      if (s === S_FAILED) return FAIL;
      if (s === S_CANCELLED) return 'rgba(255,255,255,.035)';
      return 'rgba(160,180,215,.10)';
    }

    box(ctx, x, y, w, h) {
      const r = this.mini ? 1 : Math.min(2.5, w / 4);
      ctx.beginPath();
      if (w > 3) ctx.roundRect(x, y, w, h, r);
      else ctx.rect(x, y, w, h);
      ctx.fill();
    }

    paintStill() {
      const ctx = this.still.getContext('2d');
      const g = this.geo;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, g.W + this.pad * 2, g.H + this.pad * 2);
      for (let i = 0; i < this.tiles.n; i += 1) {
        const [x, y] = this.pos(i);
        ctx.fillStyle = this.tileFill(i);
        this.box(ctx, x, y, g.cell, g.cellH);
        if (this.tiles.states[i] === S_FAILED && g.cell >= 6) {
          ctx.strokeStyle = 'rgba(40,0,6,.55)';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(x + 2, y + g.cellH - 2);
          ctx.lineTo(x + g.cell - 2, y + 2);
          ctx.stroke();
        }
      }
    }

    draw(t, dt) {
      if (!this.tiles || !this.canvas.isConnected) return false;
      const { ctx } = this;
      const g = this.geo;
      const W = g.W + this.pad * 2;
      const H = Math.ceil(g.H) + this.pad * 2;
      let settled = false;
      for (const [i, latest] of this.waiting) if (t > latest) { this.waiting.delete(i); this.landing.set(i, t); } // lost flight
      for (const [i, at] of this.landing) if (t - at >= LAND_MS) { this.landing.delete(i); settled = true; }
      if (Ticker.reduce) this.cursors.clear();
      if (settled) this.paintStill();

      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(this.still, 0, 0, W, H);

      // finished render: light runs over the tiles from the last frame outwards
      const wave = this.waveAt ? (t - this.waveAt) / WAVE_MS : -1;
      if (wave >= 1) this.waveAt = 0;
      else if (wave >= 0) {
        const [fx, fy] = this.pos(Math.min(this.waveFrom, this.tiles.n - 1));
        const reach = Math.hypot(Math.max(fx, W - fx), H) + 120;
        ctx.save();
        ctx.globalCompositeOperation = 'source-atop'; // only where there are tiles
        for (const [lag, power] of [[0, 0.95], [0.2, 0.5]]) {
          const p = clamp01((wave - lag) / 0.8);
          if (p <= 0 || p >= 1) continue;
          const r = easeOut(p) * reach;
          const inner = Math.max(0, r - 90);
          const grad = ctx.createRadialGradient(fx, fy, inner, fx, fy, r + 14);
          grad.addColorStop(0, 'rgba(255,255,255,0)');
          grad.addColorStop(0.82, `rgba(255,255,255,${power * (1 - p * 0.6)})`);
          grad.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, W, H);
        }
        ctx.restore();
      }

      for (const [i, at] of this.landing) {
        const p = (t - at) / LAND_MS;
        if (p < 0) continue;
        this.drawLanding(ctx, i, p);
      }
      for (const [i, at] of this.failing) {
        const p = (t - at) / FAIL_MS;
        if (p >= 1) this.failing.delete(i);
        else if (p >= 0) {
          const [x, y] = this.pos(i);
          const shake = Math.sin(p * 26) * (1 - p) * 3;
          ctx.drawImage(glow(FAIL), x - g.cell, y - g.cellH, g.cell * 3, g.cellH * 3);
          ctx.fillStyle = mix('#ffffff', FAIL, easeOut(p));
          this.box(ctx, x + shake, y, g.cell, g.cellH);
        }
      }
      this.drawCursors(ctx, t, dt);
      return this.busy(t);
    }

    drawLanding(ctx, i, p) {
      const g = this.geo;
      const [x, y] = this.pos(i);
      const color = this.colorFor(this.tiles.nodes[i]);
      const cx = x + g.cell / 2;
      const cy = y + g.cellH / 2;
      if (this.mini) {
        ctx.fillStyle = mix('#ffffff', color, easeOut(p));
        ctx.fillRect(x, y, g.cell, g.cellH);
        return;
      }
      const halo = g.cell * (2.6 + 1.6 * p);
      ctx.globalAlpha = (1 - p) ** 1.5;
      ctx.drawImage(glow(color), cx - halo / 2, cy - halo / 2, halo, halo);
      ctx.globalAlpha = 1;
      if (g.cell >= 6) { // shock ring
        const r = g.cell * (0.5 + 1.25 * easeOut(p));
        ctx.strokeStyle = rgba(color, 0.7 * (1 - p) ** 2);
        ctx.lineWidth = 1.4 * (1 - p) + 0.3;
        ctx.beginPath();
        ctx.roundRect(cx - r, cy - r, r * 2, r * 2, g.cell * 0.3);
        ctx.stroke();
      }
      const s = 0.55 + 0.45 * backOut(clamp01(p * 1.7));
      const w = g.cell * s;
      const h = g.cellH * s;
      ctx.fillStyle = mix('#fff8e6', color, easeOut(clamp01(p * 1.15)));
      this.box(ctx, cx - w / 2, cy - h / 2, w, h);
    }

    /** What each PC renders right now: a scan line inside the tile, bucket corners that glide to the next one. */
    drawCursors(ctx, t, dt) {
      const g = this.geo;
      const pulse = Ticker.reduce ? 1 : 0.5 + 0.5 * Math.sin(t / 300);
      for (const [id, i] of this.tiles.active) {
        const [tx, ty] = this.pos(i);
        if (this.mini) {
          ctx.fillStyle = `rgba(255,193,77,${0.35 + 0.45 * pulse})`;
          ctx.fillRect(tx, ty, Math.max(2, g.cell), g.cellH);
          continue;
        }
        let c = this.cursors.get(id);
        if (!c) {
          c = { x: tx, y: ty };
          this.cursors.set(id, c);
        }
        c.tx = tx;
        c.ty = ty;
        const k = Ticker.reduce ? 1 : 1 - Math.exp(-dt / 95);
        // to the next row: jump, a slide across the whole grid would look like an error
        if (Math.abs(c.y - ty) > 0.5 && Math.abs(c.x - tx) > g.cell * 4) Object.assign(c, { x: tx, y: ty });
        c.x += (tx - c.x) * k;
        c.y += (ty - c.y) * k;
        const scan = Ticker.reduce ? 0.5 : (t / 1300 + i * 0.13) % 1;
        ctx.fillStyle = `rgba(255,193,77,${0.14 + 0.1 * pulse})`;
        this.box(ctx, c.x, c.y, g.cell, g.cellH);
        ctx.fillStyle = 'rgba(255,193,77,.38)';
        ctx.fillRect(c.x + 1, c.y + 1, g.cell - 2, (g.cellH - 2) * scan);
        ctx.fillStyle = '#ffe3a8';
        ctx.fillRect(c.x + 1, c.y + 1 + (g.cellH - 3) * scan, g.cell - 2, 1);
        const out = 1.4 + pulse * 1.2;
        ctx.globalAlpha = 0.55;
        ctx.drawImage(glow(AMBER), c.x - g.cell * 0.8, c.y - g.cellH * 0.8, g.cell * 2.6, g.cellH * 2.6);
        ctx.globalAlpha = 0.75 + 0.25 * pulse;
        brackets(ctx, c.x - out, c.y - out, g.cell + out * 2, g.cellH + out * 2, g.cell >= 8 ? 1.6 : 1, AMBER);
        ctx.globalAlpha = 1;
      }
    }

    // ---------------- hover ----------------
    hit(clientX, clientY) {
      if (!this.geo || !this.tiles) return null;
      const rect = this.canvas.getBoundingClientRect();
      const g = this.geo;
      const col = Math.floor((clientX - rect.left - this.pad) / (g.cell + g.gap));
      const row = Math.floor((clientY - rect.top - this.pad) / (g.cellH + g.gap));
      if (col < 0 || col >= g.cols || row < 0) return null;
      const i = row * g.cols + col;
      return i < this.tiles.n ? i : null;
    }

    attachHover() {
      let tip = null;
      const names = ['Waiting', 'Rendering', 'Rendered', 'Failed', 'Cancelled'];
      this.canvas.addEventListener('mousemove', (e) => {
        const i = this.hit(e.clientX, e.clientY);
        if (i == null) {
          if (tip) tip.hidden = true;
          return;
        }
        if (!tip) {
          tip = document.createElement('div');
          tip.className = 'grid-tip';
          document.body.appendChild(tip);
        }
        const d = this.tiles;
        const first = i * d.step;
        const last = Math.min(d.total, first + d.step) - 1;
        const label = !d.known ? `#${first + 1}` : last > first ? `Frames ${d.start + first}–${d.start + last}` : `Frame ${d.start + first}`;
        const state = [...d.active.values()].includes(i) ? 'Rendering now' : names[d.states[i]];
        const node = d.nodes[i];
        tip.innerHTML = `<b>${label}</b>&nbsp; ${state}${node ? ` on ${escapeHtml(node)}` : ''}`;
        tip.style.left = `${Math.max(90, Math.min(window.innerWidth - 90, e.clientX))}px`;
        tip.style.top = `${e.clientY}px`;
        tip.hidden = false;
      });
      this.canvas.addEventListener('mouseleave', () => { if (tip) tip.hidden = true; });
      this.disposeTip = () => { if (tip) tip.remove(); };
    }

    dispose() {
      this.ro.disconnect();
      Ticker.remove(this.tick);
      if (this.disposeTip) this.disposeTip();
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /** Throughput line in the queue header. It scrolls like a film strip: one notch per sample. */
  class Spark {
    constructor(canvas) {
      this.canvas = canvas;
      this.values = [];
      this.max = 1;
      this.at = 0;
      this.tick = (t, dt) => this.draw(t, dt);
    }

    push(value, live) {
      const now = performance.now();
      if (now - this.at < 900) return;
      this.at = now;
      this.values.push(value);
      if (this.values.length > 62) this.values.shift();
      if (live && !Ticker.reduce) Ticker.add(this.tick);
      else this.draw(now + 1000, 1000);
    }

    draw(t, dt) {
      const { canvas, values } = this;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = canvas.clientWidth;
      const H = canvas.clientHeight;
      if (!W) return false;
      if (canvas.width !== Math.round(W * dpr)) {
        canvas.width = Math.round(W * dpr);
        canvas.height = Math.round(H * dpr);
      }
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const slot = (W - 8) / 59;
      const p = clamp01((t - this.at) / 1000); // the newest sample slides in during its second
      const shift = (1 - p) * slot;
      ctx.fillStyle = 'rgba(160,180,215,.14)';
      for (let i = 0; i <= 60; i += 1) ctx.fillRect(i * slot + shift - slot, H - 3, 1.5, 3);
      const n = values.length;
      if (n >= 2) {
        const goal = Math.max(1, ...values) * 1.18;
        this.max += (goal - this.max) * (1 - Math.exp(-dt / 260));
        const X = (i) => W - 6 - (n - 1 - i) * slot + shift;
        const Y = (v) => H - 6 - (v / this.max) * (H - 13);
        const tipX = W - 6;
        const tipY = Y(values[n - 2] + (values[n - 1] - values[n - 2]) * p);
        ctx.beginPath();
        ctx.moveTo(X(0), Y(values[0]));
        for (let i = 1; i < n - 1; i += 1) {
          const mx = (X(i - 1) + X(i)) / 2;
          ctx.bezierCurveTo(mx, Y(values[i - 1]), mx, Y(values[i]), X(i), Y(values[i]));
        }
        ctx.lineTo(tipX, tipY);
        ctx.strokeStyle = AMBER;
        ctx.lineWidth = 1.7;
        ctx.lineJoin = 'round';
        ctx.stroke();
        ctx.lineTo(tipX, H - 4);
        ctx.lineTo(X(0), H - 4);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, 0, 0, H);
        grad.addColorStop(0, 'rgba(255,193,77,.3)');
        grad.addColorStop(1, 'rgba(255,193,77,0)');
        ctx.fillStyle = grad;
        ctx.fill();
        ctx.drawImage(glow(AMBER), tipX - 11, tipY - 11, 22, 22);
        ctx.fillStyle = '#ffe3a8';
        ctx.beginPath();
        ctx.arc(tipX, tipY, 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
      return p < 1 && !Ticker.reduce ? 'slow' : false;
    }
  }

  Object.assign(window.FG, { FrameGridView, Spark, frameData, escapeHtml });
})();
