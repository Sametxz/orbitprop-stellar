// Small helpers shared by the landing page's scripts, and its one
// requestAnimationFrame loop. These modules are loaded in the browser after
// the page is on screen (see Landing.tsx); the page reads fine without them.

export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const root = document.documentElement;

const calmQ = matchMedia('(prefers-reduced-motion:reduce)');
export const wideQ = matchMedia('(min-width:1180px)');
export const heroQ = matchMedia('(min-width:960px)');
/** The visitor asked for less motion (a live binding: it follows the setting). */
export let calm = calmQ.matches;
export const onCalm = (f) => calmQ.addEventListener('change', f);
onCalm((e) => {
  calm = e.matches;
});

export const DPR = (cap) => Math.min(devicePixelRatio || 1, cap);
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** One broken drawing must not take the others down. */
export const guard = (name, f) => {
  try {
    return f();
  } catch (e) {
    console.error(name, e);
  }
};

/** A CSS cubic-bezier, solved for one x. */
export const bezier = (a, b, c, d) => (x) => {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let lo = 0,
    hi = 1,
    t = x;
  const f = (p, q) => 3 * p * t * (1 - t) ** 2 + 3 * q * t * t * (1 - t) + t ** 3;
  for (let i = 0; i < 24; i++) {
    t = (lo + hi) / 2;
    if (f(a, c) < x) lo = t;
    else hi = t;
  }
  return f(b, d);
};

/** Frame callbacks; each returns true while it needs another frame. */
export const tasks = new Set();
let raf = 0;
export const wake = () => {
  if (!raf && !document.hidden) raf = requestAnimationFrame(tick);
};
function tick(now) {
  raf = 0;
  let more = false;
  tasks.forEach((t) => {
    try {
      if (t(now)) more = true;
    } catch (e) {
      tasks.delete(t);
      console.error('frame', e);
    }
  });
  if (more) wake();
}
