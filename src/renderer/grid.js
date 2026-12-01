'use strict';
// The frame grid: one tile per frame. Queued tiles are dim, the frame a node is rendering right now
// gets amber bucket corners, finished frames light up in the color of the PC that rendered them.

(function () {
  const S_QUEUED = 0;
  const S_RUNNING = 1;
  const S_DONE = 2;
  const S_FAILED = 3;
  const S_CANCELLED = 4;
  const CODES = { queued: S_QUEUED, running: S_RUNNING, done: S_DONE, failed: S_FAILED, cancelled: S_CANCELLED };

  const AMBER = '#ffc14d';
  const FAIL = '#ff5d6e';
  const FLASH_MS = 900;
  const SWEEP_MS = 1400;

  const Animator = {
    views: new Set(),
    running: false,
    reduce: false,
    last: 0,
    add(view) {
      this.views.add(view);
      this.kick();
    },
    remove(view) {
      this.views.delete(view);
    },
    kick() {
      if (this.running || document.hidden) return;
      this.running = true;
      requestAnimationFrame((t) => this.loop(t));
    },
    loop(t) {
      if (document.hidden) {
        this.running = false;
        return;
      }
      const busy = [...this.views].filter((v) => v.canvas.isConnected && v.animating(t));
      const fast = busy.some((v) => v.hasFastAnim(t));
      const interval = fast ? 33 : 66; // 30fps for flashes, 15fps for the idle bucket pulse
      if (t - this.last >= interval) {
        this.last = t;
        for (const v of busy) v.draw(t);
      }
      for (const v of [...this.views]) if (!v.canvas.isConnected) this.views.delete(v);
      if (busy.length && !this.reduce) requestAnimationFrame((tt) => this.loop(tt));
      else this.running = false;
    },
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) Animator.kick();
  });

  /** Turn a job from the manager into per-frame state. */
  function frameData(job) {
    const known = job.start != null;
    const tasks = [...(job.tasks || [])].sort((a, b) => a.seq - b.seq);
    if (!known) {
      // Project range: we only know how many frames are done so far.
      const tiles = [];
      for (const t of tasks) {
        const n = t.st === 'done' ? (t.fd || 0) : t.st === 'running' ? t.fd || 0 : 0;
        for (let i = 0; i < n; i += 1) tiles.push({ s: S_DONE, w: t.w });
        if (t.st === 'running') tiles.push({ s: S_RUNNING, w: t.w, active: true });
        if (t.st === 'queued') tiles.push({ s: S_QUEUED });
        if (t.st === 'failed') tiles.push({ s: S_FAILED, w: t.w });
      }
      if (!tiles.length) tiles.push({ s: S_QUEUED });
      const states = new Uint8Array(tiles.length);
      const nodes = new Array(tiles.length);
      const active = new Set();
      tiles.forEach((tile, i) => {
        states[i] = tile.s;
        nodes[i] = tile.w || null;
        if (tile.active) active.add(i);
      });
      return { total: tiles.length, start: 1, states, nodes, active, known };
    }
    const total = job.end - job.start + 1;
    const states = new Uint8Array(total);
    const nodes = new Array(total).fill(null);
    const active = new Set();
    for (const t of tasks) {
      if (t.s == null) continue;
      for (let f = t.s; f <= t.e; f += 1) {
        const i = f - job.start;
        if (i < 0 || i >= total) continue;
        if (t.st === 'running') {
          const doneInChunk = f - t.s < (t.fd || 0);
          states[i] = doneInChunk ? S_DONE : S_RUNNING;
          nodes[i] = t.w;
        } else if (t.st === 'done') {
          states[i] = S_DONE;
          nodes[i] = t.w;
        } else {
          states[i] = CODES[t.st] ?? S_QUEUED;
          nodes[i] = t.st === 'failed' ? t.w : null;
        }
      }
      if (t.st === 'running') {
        const i = t.s + (t.fd || 0) - job.start;
        if (i >= 0 && i < total && t.s + (t.fd || 0) <= t.e) active.add(i);
      }
    }
    return { total, start: job.start, states, nodes, active, known };
  }

  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    const n = Number.parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function mix(a, b, t) {
    const A = hexToRgb(a);
    const B = hexToRgb(b);
    return `rgb(${Math.round(A[0] + (B[0] - A[0]) * t)},${Math.round(A[1] + (B[1] - A[1]) * t)},${Math.round(A[2] + (B[2] - A[2]) * t)})`;
  }
  const easeOut = (t) => 1 - (1 - t) ** 3;

  class FrameGridView {
    constructor(canvas, { mini = false, maxHeight = 72, colorFor } = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.mini = mini;
      this.maxHeight = maxHeight;
      this.colorFor = colorFor || (() => '#4fd1a5');
      this.data = null;
      this.prev = null;
      this.flashes = new Map();
      this.sweepAt = 0;
      this.status = null;
      this.geo = null;
      this.width = 0;
      if (!mini) this.attachHover();
      this.ro = new ResizeObserver(() => {
        if (Math.abs(this.canvas.clientWidth - this.width) > 1) this.draw(performance.now(), true);
      });
      this.ro.observe(canvas);
    }

    set(job, { animate = true } = {}) {
      const data = frameData(job);
      const now = performance.now();
      if (animate && this.prev && this.prev.total === data.total && !Animator.reduce) {
        for (let i = 0; i < data.total; i += 1) {
          if (data.states[i] === S_DONE && this.prev.states[i] !== S_DONE) this.flashes.set(i, now + Math.random() * 120);
        }
      }
      if (animate && this.status && this.status !== 'done' && job.status === 'done' && !Animator.reduce) this.sweepAt = now;
      this.status = job.status;
      this.prev = data;
      this.data = data;
      this.draw(now, true);
      if (this.animating(now)) Animator.add(this);
    }

    animating(t) {
      if (!this.data || Animator.reduce) return false;
      return this.data.active.size > 0 || this.hasFastAnim(t);
    }

    hasFastAnim(t) {
      if (this.sweepAt && t - this.sweepAt < SWEEP_MS) return true;
      for (const [, start] of this.flashes) if (t - start < FLASH_MS) return true;
      return false;
    }

    layout() {
      const W = Math.max(40, this.canvas.clientWidth);
      const total = this.data.total;
      let cell;
      let gap;
      let cols;
      let rows;
      if (this.mini) {
        gap = total > 120 ? 0 : 1;
        cols = total;
        rows = 1;
        cell = (W - gap * (cols - 1)) / cols;
        return { W, H: 10, cell, cellH: 10, gap, cols, rows };
      }
      gap = 2;
      for (cell = 15; cell >= 3; cell -= 1) {
        if (cell < 6) gap = 1;
        cols = Math.max(1, Math.floor((W + gap) / (cell + gap)));
        rows = Math.ceil(total / cols);
        if (rows * (cell + gap) - gap <= this.maxHeight) break;
      }
      if (cell < 3) {
        cell = 2;
        gap = 1;
        cols = Math.max(1, Math.floor((W + gap) / (cell + gap)));
        rows = Math.ceil(total / cols);
      }
      // stretch cells so the grid fills the width exactly when it is a single row
      if (rows === 1) cell = Math.min(28, (W - gap * (total - 1)) / total);
      const H = Math.max(cell, rows * (cell + gap) - gap);
      return { W, H, cell, cellH: cell, gap, cols, rows };
    }

    draw(t, relayout = false) {
      if (!this.data) return;
      const dpr = window.devicePixelRatio || 1;
      if (relayout || !this.geo || this.canvas.clientWidth !== this.width) {
        this.geo = this.layout();
        this.width = this.canvas.clientWidth;
        this.canvas.style.height = `${Math.ceil(this.geo.H)}px`;
        this.canvas.width = Math.round(this.geo.W * dpr);
        this.canvas.height = Math.round(Math.ceil(this.geo.H) * dpr);
      }
      const { ctx } = this;
      const g = this.geo;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, g.W, g.H);
      const { states, nodes, active, total } = this.data;
      const pulse = 0.55 + 0.45 * Math.sin(t / 260);
      const sweepT = this.sweepAt ? (t - this.sweepAt) / SWEEP_MS : 2;
      const r = this.mini ? 1 : Math.min(2.5, g.cell / 4);

      for (let i = 0; i < total; i += 1) {
        const col = i % g.cols;
        const row = Math.floor(i / g.cols);
        let x = col * (g.cell + g.gap);
        let y = row * (g.cellH + g.gap);
        let w = g.cell;
        let h = g.cellH;
        const s = states[i];
        let fill;
        let glow = 0;
        if (s === S_DONE) {
          fill = this.colorFor(nodes[i]);
          const fs = this.flashes.get(i);
          if (fs != null) {
            const p = (t - fs) / FLASH_MS;
            if (p >= 1) this.flashes.delete(i);
            else if (p >= 0) {
              const e = easeOut(p);
              fill = mix('#fff6dc', fill, e);
              glow = (1 - e) * 14;
              const grow = (1 - e) * 0.45 * w;
              x -= grow / 2;
              y -= grow / 2;
              w += grow;
              h += grow;
            } else {
              fill = 'rgba(255,193,77,0.18)';
            }
          }
        } else if (s === S_RUNNING) {
          fill = active.has(i) ? `rgba(255,193,77,${0.14 + 0.16 * pulse})` : 'rgba(255,193,77,0.10)';
        } else if (s === S_FAILED) {
          fill = FAIL;
        } else if (s === S_CANCELLED) {
          fill = 'rgba(255,255,255,0.035)';
        } else {
          fill = 'rgba(160,180,215,0.10)';
        }
        if (sweepT < 1.2) {
          const pos = (col / g.cols + row / (g.rows * 3));
          const d = Math.abs(pos - (sweepT * 1.4 - 0.2));
          if (d < 0.12 && s === S_DONE) {
            fill = mix('#ffffff', this.colorFor(nodes[i]), d / 0.12);
          }
        }
        if (glow) {
          ctx.shadowColor = fill;
          ctx.shadowBlur = glow;
        }
        ctx.fillStyle = fill;
        if (r > 0.6 && w > 3) {
          ctx.beginPath();
          ctx.roundRect(x, y, w, h, r);
          ctx.fill();
        } else {
          ctx.fillRect(x, y, w, h);
        }
        if (glow) ctx.shadowBlur = 0;
        if (s === S_FAILED && w >= 6) {
          ctx.strokeStyle = 'rgba(40,0,6,0.55)';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(x + 2, y + h - 2);
          ctx.lineTo(x + w - 2, y + 2);
          ctx.stroke();
        }
      }

      // bucket corners on the frame each node is rendering right now
      if (!this.mini) {
        for (const i of active) {
          const col = i % g.cols;
          const row = Math.floor(i / g.cols);
          const breathe = 1 + pulse * 1.5;
          const x = col * (g.cell + g.gap) - breathe;
          const y = row * (g.cellH + g.gap) - breathe;
          const w = g.cell + breathe * 2;
          const h = g.cellH + breathe * 2;
          const L = Math.max(3, w * 0.34);
          ctx.strokeStyle = AMBER;
          ctx.globalAlpha = 0.65 + 0.35 * pulse;
          ctx.lineWidth = g.cell >= 8 ? 1.6 : 1;
          ctx.shadowColor = AMBER;
          ctx.shadowBlur = 6;
          ctx.beginPath();
          ctx.moveTo(x, y + L); ctx.lineTo(x, y); ctx.lineTo(x + L, y);
          ctx.moveTo(x + w - L, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + L);
          ctx.moveTo(x + w, y + h - L); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - L, y + h);
          ctx.moveTo(x + L, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + h - L);
          ctx.stroke();
          ctx.shadowBlur = 0;
          ctx.globalAlpha = 1;
        }
      }
    }

    hit(clientX, clientY) {
      if (!this.geo || !this.data) return null;
      const rect = this.canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      const g = this.geo;
      const col = Math.floor(x / (g.cell + g.gap));
      const row = Math.floor(y / (g.cellH + g.gap));
      if (col < 0 || col >= g.cols || row < 0) return null;
      const i = row * g.cols + col;
      if (i >= this.data.total) return null;
      return i;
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
        const d = this.data;
        const frame = d.known ? d.start + i : i + 1;
        const state = d.active.has(i) ? 'Rendering now' : names[d.states[i]];
        const node = d.nodes[i];
        tip.innerHTML = `<b>${d.known ? `Frame ${frame}` : `#${frame}`}</b>&nbsp; ${state}${node ? ` on ${escapeHtml(node)}` : ''}`;
        tip.style.left = `${e.clientX}px`;
        tip.style.top = `${e.clientY}px`;
        tip.hidden = false;
      });
      this.canvas.addEventListener('mouseleave', () => { if (tip) tip.hidden = true; });
      this.disposeTip = () => { if (tip) tip.remove(); };
    }

    dispose() {
      this.ro.disconnect();
      Animator.remove(this);
      if (this.disposeTip) this.disposeTip();
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /** Throughput sparkline in the queue header. */
  function drawSpark(canvas, values) {
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth || 220;
    const H = canvas.clientHeight || 48;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const n = values.length;
    // baseline ticks: one per sample slot, like a timeline
    ctx.fillStyle = 'rgba(160,180,215,0.12)';
    for (let i = 0; i < 60; i += 1) ctx.fillRect((i / 59) * (W - 2), H - 3, 1.5, 3);
    if (n < 2) return;
    const max = Math.max(1, ...values) * 1.15;
    const pts = values.map((v, i) => [(i / (60 - 1)) * (W - 4) + (W - 4) * (1 - (n - 1) / 59), H - 5 - (v / max) * (H - 10)]);
    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, 'rgba(255,193,77,0.28)');
    grad.addColorStop(1, 'rgba(255,193,77,0)');
    ctx.beginPath();
    ctx.moveTo(pts[0][0], H - 4);
    for (const [x, y] of pts) ctx.lineTo(x, y);
    ctx.lineTo(pts[pts.length - 1][0], H - 4);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.strokeStyle = AMBER;
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.stroke();
    const [lx, ly] = pts[pts.length - 1];
    ctx.fillStyle = AMBER;
    ctx.shadowColor = AMBER;
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.arc(lx, ly, 2.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
  }

  window.FG = window.FG || {};
  Object.assign(window.FG, { FrameGridView, Animator, frameData, drawSpark, escapeHtml });
})();
