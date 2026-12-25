'use strict';
// The empty queue shows what FrameGrid does: four PCs render one picture, bucket by bucket.
// It is a real (tiny) ray tracer, so every bucket you see is computed at that moment. One picture at a
// time: rough preview, final pass, a pause, then the next camera angle. The last one stays when the window loses focus.

(function () {
  const { Ticker, brackets, glow } = window.FG;
  const COLORS = ['#4fd1a5', '#6cb6ff', '#b39bff', '#ff86b4'];
  const B = 24; // bucket size in picture pixels

  const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  // centre, radius, colour, mirror
  const SPHERES = [
    [[0, 1, 0], 1, [0.95, 0.62, 0.2], 0.3],
    [[-2.15, 0.7, 0.7], 0.7, [0.2, 0.74, 0.57], 0.14],
    [[1.95, 0.62, 1.05], 0.62, [0.32, 0.58, 0.98], 0.2],
    [[-0.95, 0.36, 1.95], 0.36, [0.62, 0.5, 0.98], 0.1],
    [[0.75, 0.3, 2.15], 0.3, [0.98, 0.42, 0.62], 0.1],
    [[3.5, 1.15, -1.7], 1.15, [0.78, 0.82, 0.9], 0.62],
    [[-3.9, 1.0, -1.9], 1.0, [0.26, 0.34, 0.5], 0.42],
  ];
  const LIGHT = norm([-0.55, 0.95, 0.55]);
  const RIM = norm([0.9, 0.35, -0.5]);

  function hitSphere(o, d, far) {
    let best = far;
    let id = -1;
    for (let i = 0; i < SPHERES.length; i += 1) {
      const [c, r] = SPHERES[i];
      const x = o[0] - c[0];
      const y = o[1] - c[1];
      const z = o[2] - c[2];
      const b = x * d[0] + y * d[1] + z * d[2];
      const disc = b * b - (x * x + y * y + z * z - r * r);
      if (disc <= 0) continue;
      const t = -b - Math.sqrt(disc);
      if (t > 0.001 && t < best) { best = t; id = i; }
    }
    return [best, id];
  }

  function trace(o, d, depth) {
    const [ts, id] = hitSphere(o, d, 1e9);
    const tp = d[1] < 0 ? -o[1] / d[1] : 1e9;
    if (id < 0 && tp > 60) { // backdrop: blue graphite with a warm horizon
      const h = Math.max(0, 1 - Math.abs(d[1]) * 3.2);
      return [0.04 + 0.12 * h * h, 0.055 + 0.07 * h * h, 0.09 + 0.08 * h];
    }
    const t = Math.min(ts, tp);
    const p = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
    let n = [0, 1, 0];
    let color;
    let mirror = 0.1;
    if (tp < ts) {
      const gx = Math.abs(p[0] - Math.round(p[0]));
      const gz = Math.abs(p[2] - Math.round(p[2]));
      const line = Math.min(gx, gz) < 0.02 ? 0.17 : 0;
      color = [0.1 + line, 0.13 + line, 0.19 + line];
    } else {
      const [c, r, col, m] = SPHERES[id];
      n = [(p[0] - c[0]) / r, (p[1] - c[1]) / r, (p[2] - c[2]) / r];
      color = col;
      mirror = m;
    }
    const q = [p[0] + n[0] * 0.002, p[1] + n[1] * 0.002, p[2] + n[2] * 0.002];
    // soft shadow: a few rays to a round light
    let light = 0;
    const rays = depth ? 1 : 3;
    for (let k = 0; k < rays; k += 1) {
      const j = depth ? 0 : 0.17;
      const l = norm([LIGHT[0] + (Math.random() - 0.5) * j, LIGHT[1] + (Math.random() - 0.5) * j, LIGHT[2] + (Math.random() - 0.5) * j]);
      if (hitSphere(q, l, 1e9)[1] < 0) light += 1 / rays;
    }
    // contact darkening on the floor
    let occ = 1;
    if (tp < ts) for (const [c, r] of SPHERES) occ *= 1 - 0.62 * Math.exp(-((Math.hypot(p[0] - c[0], p[2] - c[2]) / r) ** 2) * 1.5);
    const diff = Math.max(0, dot(n, LIGHT)) * light;
    const rim = Math.max(0, dot(n, RIM)) * 0.22;
    const sky = (0.24 + 0.2 * n[1]) * occ;
    let out = [color[0] * (diff * 1.12 + sky + rim), color[1] * (diff * 1.03 + sky + rim * 1.1), color[2] * (diff * 0.9 + sky * 1.2 + rim * 1.5)];
    const dn = dot(d, n);
    const r = [d[0] - 2 * dn * n[0], d[1] - 2 * dn * n[1], d[2] - 2 * dn * n[2]];
    const fresnel = mirror + (1 - mirror) * 0.5 * (1 + dn) ** 5;
    if (depth < 2 && fresnel > 0.02) {
      const s = trace(q, r, depth + 1);
      out = out.map((v, i) => v * (1 - fresnel) + s[i] * fresnel);
    }
    if (tp >= ts) {
      const spec = light * Math.max(0, dot(r, LIGHT)) ** 90 * 0.9;
      out = out.map((v) => v + spec);
    }
    const fog = 1 - Math.exp(-Math.max(0, t - 12) * 0.05);
    return [out[0] * (1 - fog) + 0.1 * fog, out[1] * (1 - fog) + 0.095 * fog, out[2] * (1 - fog) + 0.14 * fog];
  }

  class HeroRender {
    constructor(canvas) {
      this.canvas = canvas;
      this.W = 624;
      this.H = 216;
      canvas.width = this.W;
      canvas.height = this.H;
      this.ctx = canvas.getContext('2d');
      this.film = document.createElement('canvas'); // the picture without buckets on top
      this.film.width = this.W;
      this.film.height = this.H;
      this.fctx = this.film.getContext('2d');
      this.shot = 0;
      this.tick = (t) => this.draw(t);
      this.begin();
    }

    begin() {
      const a = -0.35 + this.shot * 0.95;
      const eye = [Math.sin(a) * 11.5, 2.9 + 0.8 * Math.sin(this.shot * 2.1), Math.cos(a) * 11.5];
      const fwd = norm([-eye[0], 0.72 - eye[1], -eye[2]]);
      const right = norm([-fwd[2], 0, fwd[0]]);
      const up = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]];
      this.cam = { eye, fwd, right, up };
      // spiral from the middle, like a real renderer
      this.todo = [];
      for (let y = 0; y < this.H; y += B) for (let x = 0; x < this.W; x += B) this.todo.push({ x, y, d: Math.max(Math.abs(x + B / 2 - this.W / 2) / 1.7, Math.abs(y + B / 2 - this.H / 2)), a: Math.atan2(y + B / 2 - this.H / 2, x + B / 2 - this.W / 2) });
      this.todo.sort((p, q) => Math.round(p.d / B) - Math.round(q.d / B) || p.a - q.a);
      this.rough = [...this.todo];
      this.pcs = COLORS.map((color) => ({ color, b: null, row: 0 }));
      this.flash = [];
      this.holdUntil = 0;
      this.shot += 1;
    }

    ray(px, py) {
      const { eye, fwd, right, up } = this.cam;
      const u = ((px - this.W / 2) / this.H) * 0.4;
      const v = (-(py - this.H / 2) / this.H) * 0.4;
      return trace(eye, norm([fwd[0] + right[0] * u + up[0] * v, fwd[1] + right[1] * u + up[1] * v, fwd[2] + right[2] * u + up[2] * v]), 0);
    }

    /** One strip of a bucket. `cell` > 1 gives the blocky preview. */
    strip(b, y0, y1, cell, samples) {
      const w = Math.min(B, this.W - b.x);
      const h = Math.min(y1, this.H - b.y) - y0;
      if (h <= 0) return;
      const img = this.fctx.createImageData(w, h);
      for (let y = 0; y < h; y += cell) {
        for (let x = 0; x < w; x += cell) {
          let r = 0;
          let g = 0;
          let bl = 0;
          for (let s = 0; s < samples; s += 1) {
            const ox = samples > 1 ? ((s % 2) + 0.5) / 2 : cell / 2;
            const oy = samples > 1 ? (Math.floor(s / 2) + 0.5) / 2 : cell / 2;
            const c = this.ray(b.x + x + ox, b.y + y0 + y + oy);
            r += c[0]; g += c[1]; bl += c[2];
          }
          const tone = (v) => 255 * Math.min(1, (v / samples) / (1 + (v / samples) * 0.22)) ** (1 / 1.35);
          for (let yy = y; yy < Math.min(h, y + cell); yy += 1) {
            for (let xx = x; xx < Math.min(w, x + cell); xx += 1) {
              const o = (yy * w + xx) * 4;
              img.data[o] = tone(r);
              img.data[o + 1] = tone(g);
              img.data[o + 2] = tone(bl);
              img.data[o + 3] = 255;
            }
          }
        }
      }
      this.fctx.putImageData(img, b.x, b.y + y0);
    }

    /** The whole picture at once, without motion. */
    still() {
      for (const b of this.todo) this.strip(b, 0, B, 1, 4);
      this.todo = [];
      this.rough = [];
      this.ctx.drawImage(this.film, 0, 0);
    }

    start() {
      if (Ticker.reduce) {
        if (this.todo.length) this.still();
      } else Ticker.add(this.tick);
    }

    draw(t) {
      if (!this.canvas.isConnected || !this.canvas.offsetParent || Ticker.reduce) return false;
      // the rough preview washes over the old picture first
      for (let k = 0; k < 9 && this.rough.length; k += 1) this.strip(this.rough.shift(), 0, B, 6, 1);
      if (!this.rough.length) {
        this.pcs.forEach((pc, k) => {
          if (!pc.b) {
            if (!this.todo.length) return;
            // every PC works in its own part of what is left, so the buckets spread out
            pc.b = this.todo.splice(Math.min(this.todo.length - 1, k * 3), 1)[0];
            pc.row = 0;
          }
          const step = 2 + (k % 3); // no two PCs are equally fast
          this.strip(pc.b, pc.row, Math.min(B, pc.row + step), 1, 4);
          pc.row += step;
          if (pc.row >= B) {
            this.flash.push({ ...pc.b, color: pc.color, at: t });
            pc.b = null;
          }
        });
      }
      const { ctx } = this;
      ctx.drawImage(this.film, 0, 0);
      this.flash = this.flash.filter((f) => t - f.at < 700);
      for (const f of this.flash) {
        const p = (t - f.at) / 700;
        ctx.globalAlpha = 0.5 * (1 - p) ** 2;
        ctx.fillStyle = f.color;
        ctx.fillRect(f.x, f.y, B, B);
      }
      ctx.globalAlpha = 1;
      for (const pc of this.pcs) {
        if (!pc.b) continue;
        ctx.globalAlpha = 0.5;
        ctx.drawImage(glow(pc.color), pc.b.x - B * 0.7, pc.b.y - B * 0.7, B * 2.4, B * 2.4);
        ctx.globalAlpha = 1;
        brackets(ctx, pc.b.x + 1, pc.b.y + 1, B - 2, B - 2, 2, pc.color);
      }
      if (!this.todo.length && !this.pcs.some((p) => p.b) && !this.flash.length) {
        if (!document.hasFocus()) { // nobody is watching: rest on the finished picture
          window.addEventListener('focus', () => this.start(), { once: true });
          return false;
        }
        if (!this.holdUntil) this.holdUntil = t + 3800;
        if (t > this.holdUntil) this.begin();
        return 'slow';
      }
      return 'fast';
    }
  }

  window.FG.HeroRender = HeroRender;
})();
