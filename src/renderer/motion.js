'use strict';
// Motion engine. Everything that moves runs through one clock, so the window draws nothing at all
// while nothing changes, slows down while this PC is rendering, and stops when it is not visible.
//
//   Ticker   one requestAnimationFrame loop; views return 'fast', 'slow' or false (done)
//   Flights  tiles that travel between the PC rack and the frame grids (one overlay canvas)
//   Flip     cards glide to their new place when the list changes

(function () {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

  const Ticker = {
    items: new Map(), // draw function -> time of its last frame
    running: false,
    reduce: reduced.matches,
    eco: false, // this PC renders right now: leave the GPU to the render
    add(fn) {
      if (!this.items.has(fn)) this.items.set(fn, 0);
      this.kick();
    },
    remove(fn) {
      this.items.delete(fn);
    },
    kick() {
      if (this.running || document.hidden || !this.items.size) return;
      this.running = true;
      requestAnimationFrame((t) => this.loop(t));
    },
    loop(t) {
      if (document.hidden || !this.items.size) {
        this.running = false;
        return;
      }
      const calm = this.eco || !document.hasFocus();
      for (const [fn, last] of [...this.items]) {
        const pace = fn.pace === 'slow' ? (calm ? 125 : 66) : (calm ? 33 : 0);
        if (last && t - last < pace - 2) continue;
        let next = false;
        try {
          next = fn(t, last ? Math.min(100, t - last) : 16);
        } catch (err) {
          console.error(err); // one broken view must not stop the others
        }
        if (!next) this.items.delete(fn);
        else {
          fn.pace = next;
          this.items.set(fn, t);
        }
      }
      requestAnimationFrame((tt) => this.loop(tt));
    },
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) Ticker.kick(); });

  const rgbCache = new Map();
  function rgb(hex) {
    let c = rgbCache.get(hex);
    if (!c) {
      const h = hex.replace('#', '');
      const n = Number.parseInt(h.length === 3 ? [...h].map((x) => x + x).join('') : h, 16);
      c = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      rgbCache.set(hex, c);
    }
    return c;
  }
  function rgba(hex, a) {
    const c = rgb(hex);
    return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  }
  function mix(a, b, t) {
    const A = rgb(a);
    const B = rgb(b);
    return `rgb(${A.map((v, i) => Math.round(v + (B[i] - v) * t)).join(',')})`;
  }

  // Soft glow, drawn once per colour. Live shadows are far more expensive.
  const glows = new Map();
  function glow(hex) {
    let c = glows.get(hex);
    if (!c) {
      c = document.createElement('canvas');
      c.width = 64;
      c.height = 64;
      const g = c.getContext('2d');
      const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, rgba(hex, 0.75));
      grad.addColorStop(0.35, rgba(hex, 0.28));
      grad.addColorStop(1, rgba(hex, 0));
      g.fillStyle = grad;
      g.fillRect(0, 0, 64, 64);
      glows.set(hex, c);
    }
    return c;
  }

  const easeOut = (t) => 1 - (1 - t) ** 3;
  const easeInOut = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
  const clamp01 = (t) => Math.max(0, Math.min(1, t));
  function backOut(t) {
    const c = 1.9;
    return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2;
  }

  // ---------------- flights ----------------
  const MAX_FLIGHTS = 90;
  const Flights = {
    canvas: null,
    list: [],
    /**
     * @param {{ from: {x,y,s}, to: () => ({x,y,s}|null), color: string, delay?: number, kind?: 'frame'|'claim', onLand?: Function }} f
     * @returns {boolean} false when it was not started (the caller then shows the result directly)
     */
    launch(f) {
      if (Ticker.reduce || document.hidden || this.list.length >= MAX_FLIGHTS) return false;
      const to = f.to();
      if (!to) return false;
      const dist = Math.hypot(to.x - f.from.x, to.y - f.from.y);
      this.list.push({
        ...f,
        start: performance.now() + (f.delay || 0),
        dur: Math.min(1050, 420 + dist * 0.55) * (f.kind === 'claim' ? 0.8 : 1),
        bend: (0.1 + Math.random() * 0.22) * (Math.random() < 0.72 ? -1 : 1),
        spin: (Math.random() - 0.5) * 2.4,
        last: to,
      });
      Ticker.add(this.tick);
      return true;
    },
    tick: null,
    resize() {
      const dpr = Math.min(1.5, window.devicePixelRatio || 1);
      const w = Math.round(window.innerWidth * dpr);
      const h = Math.round(window.innerHeight * dpr);
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      return dpr;
    },
    draw(t) {
      if (!this.canvas) {
        this.canvas = document.createElement('canvas');
        this.canvas.id = 'flights';
        this.canvas.setAttribute('aria-hidden', 'true');
        document.body.appendChild(this.canvas);
      }
      const dpr = this.resize();
      const ctx = this.canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      this.canvas.hidden = false;
      const landed = [];
      for (const f of this.list) {
        const p = (t - f.start) / f.dur;
        if (p < 0) continue;
        const to = f.to() || f.last; // the list may scroll while a tile is under way
        f.last = to;
        if (p >= 1) {
          landed.push(f);
          continue;
        }
        const mx = (f.from.x + to.x) / 2 - (to.y - f.from.y) * f.bend;
        const my = (f.from.y + to.y) / 2 + (to.x - f.from.x) * f.bend;
        const at = (q) => {
          const u = 1 - q;
          return [u * u * f.from.x + 2 * u * q * mx + q * q * to.x, u * u * f.from.y + 2 * u * q * my + q * q * to.y];
        };
        const e = easeInOut(p);
        const [x, y] = at(e);
        const size = f.from.s + (to.s - f.from.s) * e;
        // tail: the last stretch of the curve, fading out
        const tail = Math.max(0, e - 0.2 * Math.sin(Math.PI * clamp01(p * 1.05)));
        const steps = 10;
        const left = [];
        const right = [];
        const start = at(tail);
        let prev = start;
        for (let i = 1; i <= steps; i += 1) {
          const next = at(tail + ((e - tail) * i) / steps);
          const len = Math.hypot(next[0] - prev[0], next[1] - prev[1]) || 1;
          const half = size * 0.34 * (i / steps);
          const nx = (-(next[1] - prev[1]) / len) * half;
          const ny = ((next[0] - prev[0]) / len) * half;
          left.push([next[0] + nx, next[1] + ny]);
          right.unshift([next[0] - nx, next[1] - ny]);
          prev = next;
        }
        const fade = ctx.createLinearGradient(start[0], start[1], x, y);
        fade.addColorStop(0, rgba(f.color, 0));
        fade.addColorStop(1, rgba(f.color, 0.6));
        ctx.fillStyle = fade;
        ctx.beginPath();
        ctx.moveTo(start[0], start[1]);
        for (const q of left) ctx.lineTo(q[0], q[1]);
        for (const q of right) ctx.lineTo(q[0], q[1]);
        ctx.fill();
        const g = size * 4.2;
        ctx.globalAlpha = 0.8;
        ctx.drawImage(glow(f.color), x - g / 2, y - g / 2, g, g);
        ctx.globalAlpha = 1;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(f.spin * (1 - e));
        if (f.kind === 'claim') {
          brackets(ctx, -size / 2, -size / 2, size, size, Math.max(1.4, size * 0.13), f.color);
        } else {
          ctx.fillStyle = mix('#ffffff', f.color, clamp01(e * 1.15));
          ctx.beginPath();
          ctx.roundRect(-size / 2, -size / 2, size, size, Math.min(2.5, size / 4));
          ctx.fill();
        }
        ctx.restore();
      }
      if (landed.length) {
        this.list = this.list.filter((f) => !landed.includes(f));
        for (const f of landed) if (f.onLand) f.onLand();
      }
      if (this.list.length) return 'fast';
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      this.canvas.hidden = true;
      return false;
    },
  };
  Flights.tick = (t) => Flights.draw(t);

  /** The four corners of a render bucket. */
  function brackets(ctx, x, y, w, h, line, color) {
    const L = Math.max(3, Math.min(w, h) * 0.34);
    ctx.strokeStyle = color;
    ctx.lineWidth = line;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.moveTo(x, y + L); ctx.lineTo(x, y); ctx.lineTo(x + L, y);
    ctx.moveTo(x + w - L, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + L);
    ctx.moveTo(x + w, y + h - L); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - L, y + h);
    ctx.moveTo(x + L, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + h - L);
    ctx.stroke();
  }

  // ---------------- cards ----------------
  const EASE = 'cubic-bezier(.16, 1, .3, 1)';
  const Flip = {
    /** Run `change`, then let every element of `els` glide from where it was. */
    run(els, change) {
      if (Ticker.reduce || document.hidden) return change();
      const before = els.map((el) => [el, el.getBoundingClientRect()]);
      change();
      for (const [el, old] of before) {
        if (!el.isConnected) continue;
        const now = el.getBoundingClientRect();
        const dx = old.left - now.left;
        const dy = old.top - now.top;
        if (Math.abs(dx) + Math.abs(dy) < 1) continue;
        el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 560, easing: EASE });
      }
      return undefined;
    },
    /** Take an element out: it fades where it is while the rest closes the gap. */
    leave(el) {
      if (Ticker.reduce || document.hidden) {
        el.remove();
        return;
      }
      const box = el.parentElement.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      el.parentElement.appendChild(el); // last, so it does not count when the others are put in order
      Object.assign(el.style, { position: 'absolute', left: `${r.left - box.left}px`, top: `${r.top - box.top}px`, width: `${r.width}px`, height: `${r.height}px`, margin: 0, pointerEvents: 'none', zIndex: 0 });
      const anim = el.animate([
        { opacity: 1, clipPath: 'inset(0 0 0 0)', transform: 'none' },
        { opacity: 0, clipPath: 'inset(0 0 0 100%)', transform: 'translateX(24px)' },
      ], { duration: 420, easing: 'cubic-bezier(.5, 0, .75, 0)', fill: 'forwards' });
      const gone = () => el.remove();
      anim.onfinish = gone;
      setTimeout(gone, 700);
    },
  };

  window.FG = window.FG || {};
  Object.assign(window.FG, { Ticker, Flights, Flip, brackets, glow, rgba, mix, easeOut, easeInOut, backOut, clamp01 });
})();
