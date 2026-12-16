import { $, $$, DPR, bezier, calm, guard, heroQ, onCalm, root, tasks, wake } from './base.js';
import { gfx, rgb } from './gfx.js';

/* ---------- the clock: where the moons are follows from the time, so every visitor sees the same sky ---------- */
const RUNUP = 90,
  HOLD = 350,
  RUN = 2600,
  setEase = bezier(0.45, 0, 0.12, 1);
const frozen = () => {
  const m = /[#&]t=(-?[\d.]+)/.exec(location.hash);
  return m ? +m[1] : null;
};
const utc = () => {
  const f = frozen();
  if (f !== null) return f;
  const s = Date.now() / 1000;
  return calm ? Math.floor(s / 60) * 60 : s;
};
/* quadratic paths in planet radii from the planet's centre; T seconds per crossing. Every path starts and ends out of sight */
const TR_WIDE = [
  {
    p: [
      [0.525, -0.404],
      [-0.083, 0.023],
      [-1.024, 1.1],
    ],
    T: 300,
    ph: 0,
    r: 0.097,
  },
  {
    p: [
      [0.463, -0.024],
      [0.05, 0.518],
      [-0.23, 1.026],
    ],
    T: 600,
    ph: 0,
    r: 0.034,
  },
  {
    p: [
      [0.449, -0.957],
      [-0.01, -0.684],
      [-0.847, 1.049],
    ],
    T: 600,
    ph: 0.35,
    r: 0.052,
  },
  {
    p: [
      [0.441, 0.298],
      [0.259, 0.505],
      [0.077, 1.016],
    ],
    T: 900,
    ph: 0,
    r: 0.024,
  },
];
const TR_STACK = [
  {
    p: [
      [0.456, -0.498],
      [-0.177, -0.679],
      [-0.895, -0.219],
    ],
    T: 300,
    ph: 0,
    r: 0.092,
  },
  {
    p: [
      [0.365, -0.799],
      [-0.159, -0.87],
      [-0.839, -0.421],
    ],
    T: 600,
    ph: 0.05,
    r: 0.036,
  },
  {
    p: [
      [0.384, -0.339],
      [-0.085, -0.428],
      [-0.459, -0.125],
    ],
    T: 600,
    ph: 0,
    r: 0.052,
  },
  {
    p: [
      [0.343, -0.619],
      [-0.032, -0.753],
      [-0.814, -0.641],
    ],
    T: 900,
    ph: 0.2,
    r: 0.024,
  },
];
function poses(t, L) {
  return (heroQ.matches ? TR_WIDE : TR_STACK).map((k) => {
    const u = (((t / k.T + k.ph) % 1) + 1) % 1,
      v = 1 - u,
      [a, b, c] = k.p;
    return [L.x + L.R * (v * v * a[0] + 2 * u * v * b[0] + u * u * c[0]), L.y + L.R * (v * v * a[1] + 2 * u * v * b[1] + u * u * c[1]), k.r * L.R];
  });
}

/* ---------- stills: each is drawn when its section comes near, one per idle moment ---------- */
const PIG = {
  grey: ['#6F6963', '#CFC8BC'],
  tan: ['#8F6440', '#DDB386'],
  ash: ['#57534F', '#AFA9A0'],
  sand: ['#A9774C', '#E6C59A'],
  sulphur: ['#E6D87C', '#B98A45'],
};
/* inside an iframe a root margin only counts when the root is this document */
export const nearby = (f, rootMargin, threshold = 0) => {
  try {
    return new IntersectionObserver(f, { root: document, rootMargin, threshold });
  } catch {
    return new IntersectionObserver(f, { rootMargin, threshold });
  }
};
export const stills = (() => {
  const queue = [];
  let running = false;
  const idle = (f) => (window.requestIdleCallback ? requestIdleCallback(f, { timeout: 400 }) : setTimeout(f, 50));
  function pump() {
    if (running || !queue.length || !gfx.g) return;
    const j = queue.find((j) => gfx.ready(...j.need));
    if (!j) return;
    running = true;
    idle(async () => {
      queue.splice(queue.indexOf(j), 1);
      j.done = true;
      j.w = j.el.clientWidth;
      j.h = j.el.clientHeight;
      try {
        if (gfx.g) await j.run(j.el);
      } catch (e) {
        console.error('still', e);
      }
      running = false;
      pump();
    });
  }
  const ask = (j) => {
    if (j.near && !j.done && !queue.includes(j)) {
      queue.push(j);
      pump();
    }
  };
  function add(el, need, run, zone = el) {
    /* zone: the block whose approach starts the drawing */
    if (!el) return; /* the section is left out, or sells fewer plans */
    const j = { el, need, run, near: false, done: false };
    let timer = 0;
    nearby((es) => {
      j.near = es[es.length - 1].isIntersecting;
      ask(j);
    }, '800px 0px').observe(zone);
    new ResizeObserver(() => {
      if (!j.done || (Math.abs(j.w - el.clientWidth) < 2 && Math.abs(j.h - el.clientHeight) < 2)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        j.done = false;
        ask(j);
      }, 180);
    }).observe(el);
  }
  return {
    add,
    pump,
    get busy() {
      return running || queue.length > 0;
    },
  };
})();

/* ---------- hero moons: eight elements moved by the compositor, so they run from first paint and while shaders compile ---------- */
export const orbits = (() => {
  const hero = $('#hero'),
    disc = $('.still'),
    M = $$('.hm i'),
    S = $$('.hs i');
  let L,
    anims = [],
    vis = true,
    opened = false;
  const at = (t, i) => {
    const m = poses(t, L)[i],
      [x, y, r] = m;
    return [x - r, y - r, x + 0.12 * L.R + r - (L.x - L.R) - 0.9 * r, y + 0.07 * L.R + 0.55 * r - (L.y - L.R) - 0.9 * r];
  };
  const tf = (a, k) => `translate(${a[k].toFixed(2)}px,${a[k + 1].toFixed(2)}px)`;
  const layout = () => {
    const a = hero.getBoundingClientRect(),
      b = disc.getBoundingClientRect(),
      R = b.width / 2;
    L = { R, x: b.left - a.left + R, y: b.top - a.top + R };
    poses(0, L).forEach(([, , r], i) => {
      M[i].style.width = M[i].style.height = 2 * r + 'px';
      S[i].style.width = S[i].style.height = 1.8 * r + 'px';
    });
  };
  const still = (t) =>
    M.forEach((m, i) => {
      const a = at(t, i);
      m.style.transform = tf(a, 0);
      S[i].style.transform = tf(a, 2);
    });
  const go = () => anims.forEach((a) => (vis && !document.hidden ? a.play() : a.pause()));
  function cruise() {
    /* one crossing per moon, 48 straight pieces of its curve, for ever */
    stop();
    const t = utc(),
      tr = heroQ.matches ? TR_WIDE : TR_STACK;
    tr.forEach((k, i) => {
      const f = Array.from({ length: 49 }, (_, n) => at((Math.min(n / 48, 0.999999) - k.ph) * k.T, i)),
        o = { duration: k.T * 1000, iterations: Infinity },
        now = ((((t / k.T + k.ph) % 1) + 1) % 1) * k.T * 1000;
      [
        M[i].animate(
          f.map((a) => ({ transform: tf(a, 0) })),
          o,
        ),
        S[i].animate(
          f.map((a) => ({ transform: tf(a, 2) })),
          o,
        ),
      ].forEach((a) => {
        a.currentTime = now;
        anims.push(a);
      });
    });
    go();
  }
  const stop = () => {
    anims.forEach((a) => a.cancel());
    anims = [];
  };
  function open() {
    /* the clock sets itself: hold, then 90 s of sky in 2.6 s */
    opened = true;
    const t0 = utc(),
      all = HOLD + RUN,
      N = 72;
    const T = Array.from({ length: N + 1 }, (_, n) => {
        const e = (n / N) * all;
        return t0 + e / 1000 - RUNUP * (1 - setEase((e - HOLD) / RUN));
      }),
      tr = heroQ.matches ? TR_WIDE : TR_STACK;
    tr.forEach((k, i) => {
      const f = [],
        u = (t) => Math.floor(t / k.T + k.ph);
      T.forEach((t, n) => {
        const a = at(t, i);
        if (n && u(t) !== u(T[n - 1])) f.push({ ...f[f.length - 1], offset: n / N });
        f.push({ m: tf(a, 0), s: tf(a, 2), offset: n / N });
      });
      anims.push(
        M[i].animate(
          f.map((q) => ({ transform: q.m, offset: q.offset })),
          { duration: all, fill: 'forwards' },
        ),
        S[i].animate(
          f.map((q) => ({ transform: q.s, offset: q.offset })),
          { duration: all, fill: 'forwards' },
        ),
      );
    });
    const last = anims[anims.length - 1];
    last.onfinish = () => {
      if (anims.includes(last)) cruise();
    };
  }
  const place = () => {
    stop();
    layout();
    still(utc());
    if (!calm && frozen() === null && M[0].animate) {
      if (opened) cruise();
      else still(utc() - RUNUP);
    }
  };
  const start = () => {
    if (!opened && L && !calm && frozen() === null && M[0].animate) open();
  };
  new ResizeObserver(() => {
    const a = hero.getBoundingClientRect();
    if (!L || a.width !== place.w || a.height !== place.h) {
      place.w = a.width;
      place.h = a.height;
      place();
    }
  }).observe(hero);
  new IntersectionObserver((es) => {
    const v = es[es.length - 1].isIntersecting;
    if (v === vis) return;
    vis = v;
    if (vis && opened && anims.length) cruise();
    else go();
  }).observe(hero);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) go();
    else if (opened && anims.length) cruise();
  });
  addEventListener('hashchange', place);
  return { place, start };
})();

/* ---------- hero: the one live planet ---------- */
export const sky = (() => {
  const hero = $('#hero'),
    c = gfx.cv,
    still = $('.still');
  let tex,
    fb,
    L,
    W,
    H,
    cw,
    ch,
    capC = 1.25,
    capS = 1.5,
    level = 0,
    cloudsOff = false;
  let live = false,
    compiled = false,
    visible = true,
    lastCloud = -1e9,
    prev = 0,
    acc = 0,
    cnt = 0;
  function setup() {
    tex = gfx.texture(4, 4);
    fb = gfx.target(tex);
    size();
    live = true;
  }
  function size() {
    const g = gfx.g,
      a = hero.getBoundingClientRect(),
      b = still.getBoundingClientRect(),
      R = b.width / 2,
      dc = DPR(capC),
      ds = DPR(capS);
    W = a.width;
    H = a.height;
    L = { R, x: b.left - a.left + R, y: b.top - a.top + R };
    c.width = Math.round(W * ds);
    c.height = Math.round(H * ds);
    cw = Math.round(W * dc);
    ch = Math.round(H * dc);
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, tex);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, cw, ch, 0, g.RGBA, g.UNSIGNED_BYTE, null);
    lastCloud = -1e9;
  }
  function cloud(T) {
    const g = gfx.g,
      u = gfx.use('cloud'),
      tilt = ((heroQ.matches ? 34 : 66) * Math.PI) / 180;
    g.uniform1f(u('mode'), 0);
    g.uniform2f(u('r'), cw, ch);
    g.uniform1f(u('T'), T);
    g.uniform3f(u('P'), L.x, L.y, L.R);
    g.uniform1f(u('dpr'), cw / W);
    g.uniform2f(u('rot'), Math.cos(tilt), Math.sin(tilt));
    gfx.draw(fb, 0, 0, cw, ch);
  }
  function light() {
    const g = gfx.g,
      u = gfx.use('sky');
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, tex);
    g.uniform1i(u('tex'), 0);
    g.uniform2f(u('r'), c.width, c.height);
    g.uniform3f(u('P'), L.x, L.y, L.R);
    g.uniform1f(u('dpr'), c.width / W);
    g.uniform1f(u('fall'), 0.8);
    g.uniform3fv(u('ground'), rgb('#24424A'));
    gfx.draw(null, 0, 0, c.width, c.height);
  }
  function watch(dt) {
    /* if frames come slowly, spend less */
    if (dt > 400 || level > 1) {
      acc = cnt = 0;
      return;
    }
    acc += dt;
    if (++cnt < 30) return;
    const avg = acc / cnt;
    acc = cnt = 0;
    if (avg < 45) return;
    level++;
    if (level === 1) {
      capC = capS = 1;
      size();
    } else cloudsOff = true;
  }
  function frame(now) {
    if (!gfx.g || !compiled) return false;
    const dt = now - prev;
    prev = now;
    if (!live) {
      setup();
    }
    const waiting = !gfx.ready('bake', 'lit');
    stills.pump();
    if (!visible) return waiting;
    const fixed = calm || frozen() !== null;
    if (!fixed) watch(dt);
    if (lastCloud < 0 || fixed || (!cloudsOff && now - lastCloud >= 98)) {
      cloud(((utc() % 420) + 420) % 420);
      light();
      lastCloud = now;
      root.classList.add('gl');
    }
    return (!fixed && !cloudsOff) || waiting;
  }
  const resumed = () => {
    acc = cnt = 0;
    prev = performance.now();
  };
  /* asks every 50 ms, outside the frame loop, so that no frame waits for the compiler */
  const poll = () =>
    guard('sky', () => {
      if (!gfx.g) return;
      if (gfx.ready('cloud', 'sky')) {
        compiled = true;
        gfx.rest();
        wake();
      } else setTimeout(poll, 50);
    });
  function boot() {
    guard('sky', () => {
      if (!gfx.start()) return;
      tasks.add(frame);
      c.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        root.classList.remove('gl');
        live = compiled = false;
        gfx.lose();
      });
      c.addEventListener('webglcontextrestored', () =>
        guard('sky', () => {
          if (gfx.start()) poll();
        }),
      );
      new ResizeObserver(() => {
        const a = hero.getBoundingClientRect();
        if (live && (a.width !== W || a.height !== H)) {
          size();
          wake();
        }
      }).observe(hero);
      new IntersectionObserver((es) => {
        const v = es[es.length - 1].isIntersecting;
        if (v && !visible) {
          visible = true;
          resumed();
          wake();
        }
        visible = v;
      }).observe(hero);
      addEventListener('hashchange', () => {
        lastCloud = -1e9;
        wake();
      });
      poll();
    });
  }
  return {
    boot,
    resumed,
    redraw() {
      lastCloud = -1e9;
      wake();
    },
  };
})();

/* ---------- the pictures further down ---------- */
const turn = (a) => [Math.cos((a * Math.PI) / 180), Math.sin((a * Math.PI) / 180)];
stills.add($('#sealed'), ['cloud'], (el) => {
  const g = gfx.g,
    W = el.clientWidth;
  return gfx.still($('#dusk'), W, el.clientHeight, DPR(1.25), 'cloud', (u, w, h) => {
    g.uniform1f(u('mode'), 1);
    g.uniform1f(u('cap'), W < 900 ? 0.45 : 1);
    g.uniform1f(u('T'), 44);
    g.uniform2f(u('r'), w, h);
    g.uniform1f(u('dpr'), w / W);
  });
});
const body = (cv, size, id, [a, b]) => {
  const g = gfx.g;
  return gfx.still(cv, size, size, DPR(2), 'moon', (u, w) => {
    g.uniform3f(u('v'), w / 2, w / 2, w / 2 - 1);
    g.uniform1f(u('id'), id);
    g.uniform1f(u('flip'), -1);
    g.uniform3fv(u('c0'), rgb(a));
    g.uniform3fv(u('c1'), rgb(b));
  });
};
[
  [21, PIG.ash],
  [12, PIG.tan],
  [0, PIG.grey],
  [16, PIG.sand],
].forEach(([id, col], i) => {
  const m = $$('#moons .moon')[i];
  stills.add(
    m,
    ['moon'],
    async () => {
      await body($('canvas', m), Math.max(60, m.clientWidth), id, col);
      m.classList.add('drawn');
    },
    $('#sizes'),
  );
});
stills.add($('.nightside'), ['cloud'], (el) => {
  const g = gfx.g,
    W = el.clientWidth;
  if (!W) return;
  return gfx.still($('canvas', el), W, el.clientHeight, 1, 'cloud', (u, w, h) => {
    const R = W * 0.72;
    g.uniform1f(u('mode'), 2);
    g.uniform1f(u('T'), 44);
    g.uniform2f(u('r'), w, h);
    g.uniform1f(u('dpr'), 1);
    g.uniform3f(u('P'), W / 2 + 24 + R, h / 2, R);
    g.uniform2fv(u('rot'), turn(34));
  });
});
stills.add($('#owned'), ['moon'], (el) => body(el, 40, 1, PIG.sulphur));
stills.add($('#start'), ['cloud'], (el) => {
  const g = gfx.g,
    W = el.clientWidth,
    H = el.clientHeight,
    wide = W >= 900,
    R = wide ? W * 0.55 : Math.max(W * 0.95, 360),
    x = W * (wide ? 0.86 : 0.78),
    o = el.getBoundingClientRect();
  let y = H * (wide ? 0.22 : 0.62) + R;
  /* the planet gives way to the copy, never the other way round */
  for (const q of $$('#start h2 span,#start .cta a')) {
    const s = document.createRange();
    s.selectNodeContents(q);
    const b = s.getBoundingClientRect(),
      dx = Math.max(0, x - (b.right - o.left)),
      need = R + 36;
    if (dx < need) y = Math.max(y, b.bottom - o.top + Math.sqrt(need * need - dx * dx));
  }
  return gfx.still($('#crescent'), W, H, DPR(1.25), 'cloud', (u, w, h) => {
    g.uniform1f(u('mode'), 3);
    g.uniform1f(u('T'), 44);
    g.uniform2f(u('r'), w, h);
    g.uniform1f(u('dpr'), w / W);
    g.uniform3f(u('P'), x, y, R);
    g.uniform2fv(u('rot'), turn(34));
  });
});
/* the access moon: bake once, relight at will. L is the direction of the light */
export const relief = (() => {
  let t = null,
    f = null,
    lit = null,
    out = null,
    S = 0,
    owner = null;
  return {
    bake(size) {
      const g = gfx.g;
      if (t && owner === g && S === size) return;
      if (owner === g && t) {
        g.deleteTexture(t);
        g.deleteTexture(lit);
        g.deleteFramebuffer(f);
        g.deleteFramebuffer(out);
      }
      S = size;
      owner = g;
      t = gfx.texture(S, S);
      f = gfx.target(t);
      const u = gfx.use('bake');
      g.uniform2f(u('r'), S, S);
      gfx.draw(f, 0, 0, S, S);
      lit = gfx.texture(S, S);
      out = gfx.target(lit);
      g.flush();
    },
    light(c, w, L) {
      const g = gfx.g;
      if (!t || !g || owner !== g || g.isContextLost()) return false;
      const u = gfx.use('lit');
      g.activeTexture(g.TEXTURE0);
      g.bindTexture(g.TEXTURE_2D, t);
      g.uniform1i(u('tex'), 0);
      g.uniform2f(u('r'), w, w);
      g.uniform1f(u('k'), (0.5 * S - 1) / S);
      g.uniform3fv(u('L'), L);
      gfx.draw(out, 0, 0, w, w);
      gfx.copy(out, c, w, w);
      return true;
    },
    get size() {
      return S;
    },
  };
})();

/* two moons that cross a still picture once every 300 s, on the same clock as the hero */
const passes = [];
function pass(sec, path, shift) {
  const el = $('.pass', sec);
  let a = [],
    vis = false;
  const clock = () => {
    const f = frozen(),
      t = (f !== null ? f * 1000 : Date.now()) + shift;
    return ((t % 3e5) + 3e5) % 3e5;
  };
  const run = () =>
    a.forEach((k) => {
      k.currentTime = clock();
      if (vis && !document.hidden && frozen() === null) k.play();
      else k.pause();
    });
  const make = () => {
    a.forEach((k) => k.cancel());
    a = [];
    if (calm || !el.animate) {
      el.style.visibility = 'hidden';
      return;
    }
    const [x0, y0, x1, y1, d, fade] = path(sec.clientWidth, sec.clientHeight, el.offsetWidth);
    if (d) el.style.width = el.style.height = d + 'px';
    el.style.visibility = 'visible';
    const o = { duration: 3e5, iterations: Infinity };
    a = [el.animate([{ transform: `translate(${x0}px,${y0}px)` }, { transform: `translate(${x1}px,${y1}px)` }], o)];
    if (fade) a.push(el.animate([{ opacity: 0 }, { opacity: 1, offset: fade }, { opacity: 1 }], o));
    run();
  };
  new ResizeObserver(make).observe(sec);
  new IntersectionObserver((es) => {
    vis = es[es.length - 1].isIntersecting;
    run();
  }).observe(sec);
  passes.push({ make, run });
}
guard('pass', () => {
  pass(
    $('#sealed'),
    (W) => {
      /* the free strip between the words of rows 2 and 3 */
      const o = $('#sealed').getBoundingClientRect().top,
        box = (q) => {
          const g = document.createRange();
          g.selectNodeContents(q);
          return g.getBoundingClientRect();
        },
        B = $$('#sealed .band'),
        end = Math.max(...$$('h3,p', B[1]).map((q) => box(q).bottom)) - o,
        top = Math.min(...$$('h3,p', B[2]).map((q) => box(q).top)) - o,
        d = Math.min(108, top - end - 8);
      return [W + 60, (end + top - d) / 2, -170, (end + top - d) / 2, d];
    },
    15e4,
  );
  pass(
    $('#start'),
    (W, H, d) => {
      if (W >= 900) return [0.62 * W, 330, W + 35, 20, 0, 0.04];
      const low = $('#start .copy').getBoundingClientRect().bottom - $('#start').getBoundingClientRect().top + 14;
      return [W + 35, Math.max(H * 0.68, low + 40), -d - 10, Math.max(H * 0.56, low)];
    },
    0,
  );
});
stills.add($('#start'), ['bake', 'lit'], async () => {
  const c = $('#start .pass canvas'),
    L = [0.5, 0.66, -0.35],
    n = Math.hypot(...L);
  if (!relief.size) relief.bake(600);
  await gfx.settled();
  relief.light(
    c,
    Math.round(c.clientWidth * DPR(2)),
    L.map((v) => v / n),
  );
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    sky.resumed();
    wake();
  }
  passes.forEach((p) => p.run());
});
addEventListener('hashchange', () => passes.forEach((p) => p.run()));
if (document.fonts) document.fonts.ready.then(() => passes.forEach((p) => p.make()));
onCalm(() => {
  sky.redraw();
  passes.forEach((p) => p.make());
});
