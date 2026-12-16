import { $, $$, DPR, bezier, calm, guard, root, tasks, wake, wideQ } from './base.js';
import { gfx } from './gfx.js';
import { nearby, orbits, relief, sky, stills } from './sky.js';

/**
 * Wire up the page. `plans` are the challenges on sale as the server read
 * them from the chain, by name; `code` is the asset they are paid in.
 */
export function start(plans, code) {
  /* ---------- one size state for the hero, the chart axis and the configurator ---------- */
  const st = { size: $('input[name="size"]:checked').value, pay: 'asset', axis: '%', on: false };
  const num = (n) => Math.round(n).toLocaleString('en-US'),
    put = (k, v) =>
      $$(`[data-v="${k}"]`).forEach((e) => {
        e.textContent = v;
      });
  const go = $('#go'),
    slot = $('#slot'),
    hole = $('#hole'),
    ring = $('#ring'),
    moonsBox = $('#moons');
  const homeOf = (s) => (s === 'Sprint' ? $('#sprintmoon') : $(`#moons input[value="${s}"]+.moon`));

  function render() {
    const p = plans[st.size],
      a = p.account,
      fee = num(p.fee),
      max = num(p.max),
      xlm = st.pay === 'XLM';
    put('size', st.size);
    put('fee', fee);
    put('max', max);
    for (const k of ['p1', 'p2', 'daily', 'loss']) {
      put(k, num((a * p.rules[k]) / 100));
      put(k + '%', (k[0] === 'p' ? '+' : '') + p.rules[k] + '%');
    }
    put('gap', 'at least ' + p.gap);
    $$('#lev span').forEach((e, i) => {
      e.textContent = p.leverage[i] || '';
    });
    $$('input[name="hero-size"],input[name="size"]').forEach((i) => {
      i.checked = i.value === st.size;
    });
    $('#price').textContent = xlm ? (p.xlm ? 'about ' + p.xlm : 'in XLM') : fee;
    $('#unit').textContent = xlm ? (p.xlm ? 'test XLM, one-time' : 'at the price at checkout') : `test ${code}, one-time`;
    $('#paynote').replaceChildren(
      ...(xlm
        ? [
            `Swapped to ${fee} test ${code} on the Stellar testnet DEX${p.rate ? `, now at about ${p.rate} XLM per ${code}` : ''}.`,
            'Two signatures: swap, then join.',
          ]
        : [`One signature, if your wallet already holds test ${code}.`]
      ).map((t) => {
        const e = document.createElement('p');
        e.textContent = t;
        return e;
      }),
    );
    slot.style.setProperty('--d', p.moon + 'px');
    hole.classList.toggle('sprinted', st.size === 'Sprint');
    hole.classList.toggle('tiny', slot.offsetWidth < 24);
    go.textContent = `Start the ${st.size} challenge`;
    go.href = p.href;
    if (st.axis !== '%') st.axis = st.size === 'Sprint' ? '%' : st.size;
    $$('input[name="axis"]').forEach((i) => {
      i.checked = i.value === st.axis;
    });
    $$('#yaxis span').forEach((s) => {
      const y = +s.dataset.y;
      s.textContent = st.axis === '%' ? y + '%' : num((a * y) / 100);
    });
  }
  /* one bar per row of words; it slides to the chosen word */
  const segs = $$('.seg').map((seg) => {
    const bar = document.createElement('i');
    bar.className = 'bar';
    seg.append(bar);
    return { seg, bar, was: false };
  });
  function placeBars(animate) {
    for (const s of segs) {
      const w = $('input:checked+span', s.seg);
      s.bar.style.opacity = w ? 1 : 0;
      if (!w) {
        s.was = false;
        continue;
      }
      const a = s.seg.getBoundingClientRect(),
        b = w.getBoundingClientRect();
      s.bar.classList.toggle('go', !!(animate && s.was));
      s.bar.style.transform = `translateX(${b.left - a.left}px) scaleX(${b.width})`;
      s.was = true;
    }
    root.classList.add('bars');
  }
  let ringD = 0,
    slotD = 0,
    ringA = null,
    slotA = null;
  function placeRing(animate) {
    const move = animate && !calm && ring.animate,
      m = st.size === 'Sprint' ? null : homeOf(st.size),
      E = { duration: 260, easing: 'cubic-bezier(.16,1,.3,1)' };
    const s = new DOMMatrix(getComputedStyle(slot).transform).a * slotD,
      sd = slot.offsetWidth;
    if (slotA) slotA.cancel();
    if (move && slotD && Math.abs(s - sd) > 0.5) slotA = slot.animate([{ transform: `scale(${s / sd})` }, { transform: 'scale(1)' }], E);
    slotD = sd;
    ring.style.visibility = m ? 'visible' : 'hidden';
    if (!m) {
      ringD = 0;
      return;
    }
    /* read where a running animation has got to before replacing it */
    const now = new DOMMatrix(getComputedStyle(ring).transform),
      was = now.a * ringD;
    if (ringA) ringA.cancel();
    const b = moonsBox.getBoundingClientRect(),
      r = m.getBoundingClientRect(),
      D = r.width + 18,
      x = r.left - b.left - 9,
      y = r.top - b.top - 9;
    ring.style.width = ring.style.height = D + 'px';
    ring.style.transform = `translate(${x}px,${y}px)`;
    if (move && ringD)
      ringA = ring.animate(
        [{ transform: `translate(${now.e}px,${now.f}px) scale(${was / D})` }, { transform: `translate(${x}px,${y}px) scale(1)` }],
        E,
      );
    ringD = D;
  }

  /* ---------- Start: the moon leaves the free side and enters the reserve ---------- */
  const flight = (() => {
    const held = $('.held'),
      tv = $('#traveler'),
      inner = $('b', tv),
      shade = $('i', tv),
      cv = $('canvas', tv);
    let anims = [],
      turnNo = 0;
    const stop = () => {
      anims.forEach((a) => a.cancel());
      anims = [];
    };
    const unhide = () => $$('.moon.away').forEach((m) => m.classList.remove('away'));
    function ends() {
      const o = held.getBoundingClientRect(),
        z = slot.getBoundingClientRect(),
        h = homeOf(st.size).getBoundingClientRect(),
        to = [z.left - o.left, z.top - o.top];
      if (wideQ.matches) return { to, from: [h.left - o.left, h.top - o.top], w: z.width };
      const cx = (to[0] + z.width / 2 - o.width / 2) / (o.width * 1.3); /* stacked: it rises over the curved night edge, straight above the slot */
      return { to, from: [to[0], o.height * (1 - Math.sqrt(1 - cx * cx)) - z.width / 2], w: z.width };
    }
    const rest = (p, dark) => {
      tv.style.transform = `translateX(${p[0]}px)`;
      inner.style.transform = `translateY(${p[1]}px)`;
      shade.style.opacity = dark;
    };
    const here = () => ({
      at: [new DOMMatrix(getComputedStyle(tv).transform).e, new DOMMatrix(getComputedStyle(inner).transform).f],
      dark: +getComputedStyle(shade).opacity,
    });
    const gone = () => {
      stop();
      tv.classList.remove('on');
      unhide();
    };
    function enter(animate) {
      const id = ++turnNo,
        mid = tv.classList.contains('on') && anims.length ? here() : null;
      stop();
      unhide();
      const home = homeOf(st.size),
        src = $('canvas', home),
        { to, from, w } = ends();
      tv.style.width = tv.style.height = w + 'px';
      if (src && home.classList.contains('drawn')) {
        cv.width = src.width;
        cv.height = src.height;
        cv.getContext('2d').drawImage(src, 0, 0);
        inner.style.background = 'none';
      } else {
        cv.width = cv.height = 1;
        inner.style.background = st.size === 'Sprint' ? '#CFC8BC' : '#A9A49B';
      }
      tv.classList.add('on');
      home.classList.add('away');
      rest(to, 0.42);
      if (!animate || calm || !tv.animate) return;
      const s = mid || { at: from, dark: 0 },
        o = { duration: 1100, fill: 'backwards' },
        E = 'cubic-bezier(.6,0,.2,1)';
      anims = [
        tv.animate([{ transform: `translateX(${s.at[0]}px)` }, { transform: `translateX(${to[0]}px)` }], { ...o, easing: E }),
        /* down first, then across, so the path bends below the button */
        inner.animate([{ transform: `translateY(${s.at[1]}px)` }, { transform: `translateY(${to[1]}px)` }], {
          ...o,
          easing: wideQ.matches ? 'cubic-bezier(.3,0,.2,1)' : E,
        }),
        shade.animate([{ opacity: s.dark }, { opacity: 0.42 }], { duration: 300, delay: 380, fill: 'backwards' }),
      ];
      anims[0].onfinish = () => {
        if (id === turnNo) anims = [];
      };
    }
    function leave(animate) {
      const id = ++turnNo;
      if (!animate || calm || !tv.animate || !tv.classList.contains('on')) {
        gone();
        return;
      }
      const s = here(),
        { from } = ends(),
        o = { duration: 450, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'both' };
      stop();
      anims = [
        tv.animate([{ transform: `translateX(${s.at[0]}px)` }, { transform: `translateX(${from[0]}px)` }], o),
        inner.animate([{ transform: `translateY(${s.at[1]}px)` }, { transform: `translateY(${from[1]}px)` }], o),
        shade.animate([{ opacity: s.dark }, { opacity: 0 }], o),
      ];
      anims[0].onfinish = () => {
        if (id === turnNo) gone();
      };
    }
    return {
      enter,
      leave,
      place() {
        if (st.on) enter(false);
      },
    };
  })();
  function pick(size) {
    if (st.on) {
      st.on = false;
      flight.leave(false);
    }
    st.size = size;
    render();
    placeRing(true);
    placeBars(true);
  }
  document.addEventListener('change', (e) => {
    const i = e.target;
    if (!i.matches('input[type=radio]')) return;
    if (i.name === 'hero-size' || i.name === 'size') pick(i.value);
    else if (i.name === 'axis') {
      st.axis = i.value;
      if (i.value === '%') {
        render();
        placeBars(true);
      } else pick(i.value);
    } else if (i.name === 'pay') {
      if (st.on) {
        st.on = false;
        flight.leave(false);
      }
      st.pay = i.value;
      render();
      placeBars(true);
    }
  });
  /* the link leads to the checkout at once; the moon crosses while that page loads */
  go.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || st.on) return;
    st.on = true;
    flight.enter(true);
  });
  addEventListener('pageshow', (e) => {
    if (e.persisted && st.on) {
      st.on = false;
      flight.leave(false);
    }
  });

  /* ---------- effects that play once, when their own drawing is in view ---------- */
  /* it has to stay in view for 350 ms, so scrolling past does not spend it */
  const once = (el, share, f, margin = '0px', dwell = 350) => {
    const need = Math.min(share, (0.6 * innerHeight) / el.offsetHeight);
    let timer = 0;
    const io = nearby(
      (es) => {
        const e = es[es.length - 1];
        clearTimeout(timer);
        if (e.isIntersecting && e.intersectionRatio >= need - 0.001)
          timer = setTimeout(() => {
            io.disconnect();
            f();
          }, dwell);
      },
      margin,
      [need],
    );
    io.observe(el);
    return io;
  };
  const below = (el) => el.getBoundingClientRect().top > innerHeight * 0.5;
  if (!calm)
    guard('chart', () => {
      const plot = $('.plot'),
        cover = $('#cover'),
        dot = $('#dot'),
        ahead = $('#ahead'),
        flat = $('i', ahead),
        one = [$('#ok1'), $('#ok1t')],
        two = $('#ok2t');
      if (!below(plot)) return;
      /* one line per account: phase 2 starts where phase 1 ends, back at the start balance */
      const lines = $$('.equity', plot).map((l) =>
          l
            .getAttribute('points')
            .trim()
            .split(' ')
            .map((p) => p.split(',').map(Number)),
        ),
        pts = lines.flat(),
        N = pts.length - 1,
        turn = lines[0].length - 1,
        box = $('svg', plot).viewBox.baseVal,
        floors = ahead.dataset.floors.split(' ').map(Number),
        floor = pts.map((p, i) => {
          const x = i === turn ? p[0] - 1 : p[0];
          return floors[Math.min(floors.length - 1, Math.floor((x / box.width) * floors.length))];
        });
      let W = plot.clientWidth;
      addEventListener('resize', () => {
        W = plot.clientWidth;
      });
      const show = (i) => {
        /* the cover is 6px wider than the plot, so that it also hides the round end of the line */
        const x = pts[i][0] / box.width;
        cover.style.transform = `scaleX(${1 - (x * W) / (W + 6)})`;
        dot.style.transform = `translate(${x * 100}%,${(pts[i][1] / box.height) * 100}%)`;
        ahead.style.transform = `translateX(${x * 100}%)`;
        flat.style.transform = `translateY(${floor[i]}%)`;
        one.forEach((e) => e.classList.toggle('later', i < turn));
        two.classList.toggle('later', i < N);
      };
      show(0);
      let s = null;
      once(plot, 0.7, () => {
        const draw = (now) => {
          if (s === null) s = now + 250;
          const i = Math.max(0, Math.min(N, Math.floor(((now - s) / 3200) * N)));
          show(i);
          if (i < N) return true;
          tasks.delete(draw);
          return false;
        };
        tasks.add(draw);
        wake();
      });
    });
  if (!calm)
    guard('proofs', () => {
      const d1 = $('#draw1'),
        d4 = $('#draw4');
      if (!d1.animate) return;
      if (below(d1)) {
        /* both versions of the drawing wait undrawn and play together, so a resize across 700px is safe */
        const IN = 900,
          A = 480,
          STAY = 120,
          B = 420,
          all = A + STAY + B;
        const V = $$('svg', d1).map((svg) => {
          const p = $('.bend', svg),
            len = p.getTotalLength(),
            full = len + 8,
            disc = $('.disc', svg),
            limb = $('.limb', svg);
          let hit = 0,
            far = 0;
          for (let i = 0; i <= 200; i++) {
            const x = p.getPointAtLength((len * i) / 200).x;
            if (x > far) {
              far = x;
              hit = (len * i) / 200;
            }
          }
          p.style.strokeDasharray = p.style.strokeDashoffset = full;
          disc.style.transform = 'translateX(240px)';
          limb.style.opacity = 0.5;
          return { p, full, hit, disc, limb };
        });
        const done = () =>
          V.forEach(({ p, disc, limb }) => {
            p.style.strokeDasharray = p.style.strokeDashoffset = disc.style.transform = limb.style.opacity = '';
          });
        let ran = false;
        const play = () => {
          if (ran) return;
          ran = true;
          let last;
          V.forEach(({ p, full, hit, disc, limb }) => {
            disc.animate([{ transform: 'translateX(240px)' }, { transform: 'none' }], { duration: IN, easing: 'cubic-bezier(.16,1,.3,1)' });
            disc.style.transform = '';
            limb.animate([{ opacity: 0.5 }, { opacity: 0.5, offset: (IN + A) / (IN + A + STAY) }, { opacity: 1 }], { duration: IN + A + STAY });
            limb.style.opacity = '';
            last = p.animate(
              [
                { strokeDashoffset: full, easing: 'linear' },
                { strokeDashoffset: full - hit, offset: A / all, easing: 'linear' },
                { strokeDashoffset: full - hit, offset: (A + STAY) / all, easing: 'ease-out' },
                { strokeDashoffset: 0 },
              ],
              { duration: all, delay: IN, fill: 'both' },
            );
            p.style.strokeDashoffset = '';
          });
          last.onfinish = () => {
            done();
            V.forEach((v) => v.p.getAnimations().forEach((a) => a.cancel()));
          };
        };
        once(d1, 0.6, play, '0px 0px -18% 0px');
        once(d1, 0.6, play, '0px', 1500); /* low in the window, but somebody is clearly looking at it */
      }
      if (below(d4))
        once(d4, 0.9, () => {
          /* A, B, A, B, then both: three changes of caller, one result */
          const blink = (a) => a.map((o, i) => ({ opacity: o, offset: i / a.length, easing: 'steps(1,end)' })).concat({ opacity: 1, offset: 1 });
          [
            [1, 0, 1, 0],
            [0, 1, 0, 1],
          ].forEach((a, i) => $$('.caller', d4)[i].animate(blink(a), { duration: 2400, delay: 300 }));
        });
    });

  /* ---------- agents: the lit share of the moon is days / 30 ---------- */
  guard('phase', () => {
    const box = $('#phasemoon'),
      cv = $('canvas', box),
      lit = $('#lit'),
      r = $('#access'),
      ease = bezier(0.4, 0, 0.2, 1);
    let shown = +r.value,
      run = null,
      dirty = false,
      armed = false,
      last = 0,
      heavy = 0,
      rest = 0;
    const paint = (day, sharp) => {
      const co = (2 * day) / 30 - 1,
        si = Math.sqrt(Math.max(0, 1 - co * co));
      if (box.classList.contains('drawn')) {
        const half = heavy > 1 && !sharp,
          t = performance.now();
        if (relief.light(cv, half ? relief.size >> 1 : relief.size, [si * Math.cos(0.32), si * Math.sin(0.32), co])) {
          if (heavy < 2) heavy = performance.now() - t > 12 ? heavy + 1 : 0;
          clearTimeout(rest);
          if (half) rest = setTimeout(() => paint(shown, true), 120);
          return;
        }
      }
      lit.setAttribute('d', `M0-299A299 299 0 0 1 0 299A${(Math.abs(co) * 299).toFixed(2)} 299 0 0 ${co < 0 ? 0 : 1} 0-299Z`);
    };
    tasks.add((now) => {
      if (run !== null) {
        if (run < 0) run = now;
        const u = Math.min(1, (now - run) / 1400);
        shown = 1 + (+r.value - 1) * ease(u);
        if (u >= 1) run = null;
        dirty = true;
      }
      if (dirty && now - last < 15.5) return true;
      if (dirty) {
        dirty = false;
        last = now;
        paint(shown);
      }
      return run !== null;
    });
    const text = () => {
      const t = r.value + (r.value === '1' ? ' day' : ' days');
      $('#days').textContent = t;
      r.setAttribute('aria-valuetext', t);
    };
    r.addEventListener('input', () => {
      run = null;
      armed = false;
      shown = +r.value;
      text();
      dirty = true;
      wake();
    });
    stills.add(box, ['bake', 'lit'], async () => {
      relief.bake(Math.min(1200, Math.round(box.clientWidth * DPR(2))));
      await gfx.settled();
      box.classList.add('drawn');
      paint(shown);
    });
    text();
    paint(shown);
    /* below the fold it waits at day 1, then waxes once to the chosen day */
    if (!calm && below(box)) {
      armed = true;
      shown = 1;
      paint(1);
      once(box, 0.6, () => {
        if (armed) {
          run = -1;
          wake();
        }
      });
    }
  });

  /* ---------- questions: all open on a wide screen, one on a phone ---------- */
  {
    const D = $$('.qs details'),
      q = matchMedia('(min-width:900px)'),
      f = () =>
        D.forEach((d, i) => {
          d.open = q.matches || !i;
          const s = $('summary', d);
          if (q.matches) {
            s.tabIndex = -1;
            s.setAttribute('role', 'heading');
            s.setAttribute('aria-level', 3);
          } else ['tabindex', 'role', 'aria-level'].forEach((a) => s.removeAttribute(a));
        });
    f();
    q.addEventListener('change', f);
  }
  const reach = () => {
    const v = $('#draw1 .w'),
      o = v && v.getBoundingClientRect();
    if (!o || !o.width) return;
    const k = o.width / 427,
      R = Math.max(150, ((root.clientWidth - o.left - 333 * k) / 2 + 60) / k),
      x = 333 + R,
      c = $('circle', v);
    c.setAttribute('cx', x);
    c.setAttribute('r', R);
    $('.limb', v).setAttribute('d', `M${x} ${55 - R}A${R} ${R} 0 0 0 ${x} ${55 + R}`);
  };
  const settle = () =>
    guard('layout', () => {
      reach();
      render();
      placeRing(false);
      placeBars(false);
      flight.place();
    });
  settle();
  let late = 0;
  addEventListener('resize', () => {
    clearTimeout(late);
    late = setTimeout(settle, 60);
  });
  if (document.fonts) {
    document.fonts.ready.then(settle);
    if (document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', settle);
  }
  orbits.place();
  /* the page and the drawn still are on screen first; the planet is built after that */
  let booted = false;
  const boot = () => {
    if (!booted) {
      booted = true;
      orbits.start();
      setTimeout(sky.boot, 0);
    }
  };
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (performance.getEntriesByName('first-contentful-paint').length) {
        boot();
        return;
      }
      setTimeout(boot, 1500);
      try {
        new PerformanceObserver((l) => {
          if (l.getEntriesByName('first-contentful-paint').length) boot();
        }).observe({ type: 'paint', buffered: true });
      } catch {
        boot();
      }
    }),
  );
}
