import { $, wait } from './base.js';
import { F_BAKE, F_CLOUD, F_LIT, F_MOON, F_SKY } from './shaders.js';

/* ---------- one GL context. Programs compile in parallel and are only checked once they are done ---------- */
export const rgb = (x) => [1, 3, 5].map((i) => parseInt(x.substr(i, 2), 16) / 255);
export const gfx = (() => {
  const cv = $('#sky'),
    SRC = { cloud: F_CLOUD, sky: F_SKY, moon: F_MOON, bake: F_BAKE, lit: F_LIT };
  let g = null,
    ext,
    P = {},
    born = 0;
  function start() {
    const o = { antialias: false, alpha: false, powerPreference: 'high-performance' };
    g = cv.getContext('webgl2', o) || cv.getContext('webgl', o);
    if (!g) return false;
    ext = g.getExtension('KHR_parallel_shader_compile');
    born = performance.now();
    P = {};
    g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), g.STATIC_DRAW);
    g.enableVertexAttribArray(0);
    g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
    const make = (t, s) => {
        const o = g.createShader(t);
        g.shaderSource(o, s);
        g.compileShader(o);
        return o;
      },
      vs = make(g.VERTEX_SHADER, 'attribute vec2 p;void main(){gl_Position=vec4(p,0,1);}');
    vsh = vs;
    make_ = make;
    add('cloud', 'sky');
    return true;
  }
  let vsh, make_;
  const add = (...ks) => {
    const make = make_,
      vs = vsh;
    for (const k of ks) {
      const p = g.createProgram(),
        fs = make(g.FRAGMENT_SHADER, SRC[k]);
      g.attachShader(p, vs);
      g.attachShader(p, fs);
      g.bindAttribLocation(p, 0, 'p');
      P[k] = { p, fs, ok: false, loc: {} };
    }
    for (const k of ks) g.linkProgram(P[k].p);
  };
  const ready = (...names) =>
    !!g &&
    names.every((k) => {
      const o = P[k];
      if (!o) return false;
      if (o.ok) return true;
      if (ext ? !g.getProgramParameter(o.p, ext.COMPLETION_STATUS_KHR) : performance.now() - born < 400) return false;
      if (!g.getProgramParameter(o.p, g.LINK_STATUS)) {
        if (g.isContextLost()) return false;
        throw new Error(k + ' ' + g.getProgramInfoLog(o.p) + g.getShaderInfoLog(o.fs));
      }
      return (o.ok = true);
    });
  const use = (k) => {
    const o = P[k];
    g.useProgram(o.p);
    return (n) => (n in o.loc ? o.loc[n] : (o.loc[n] = g.getUniformLocation(o.p, n)));
  };
  function texture(w, h, mip) {
    const t = g.createTexture();
    g.activeTexture(g.TEXTURE0);
    g.bindTexture(g.TEXTURE_2D, t);
    for (const k of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T]) g.texParameteri(g.TEXTURE_2D, k, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, mip ? g.LINEAR_MIPMAP_LINEAR : g.LINEAR);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, w, h, 0, g.RGBA, g.UNSIGNED_BYTE, null);
    return t;
  }
  function target(t) {
    const f = g.createFramebuffer();
    g.bindFramebuffer(g.FRAMEBUFFER, f);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t, 0);
    return f;
  }
  const draw = (f, x, y, w, h) => {
    g.bindFramebuffer(g.FRAMEBUFFER, f);
    g.viewport(x, y, w, h);
    g.drawArrays(g.TRIANGLES, 0, 3);
  };
  const copy = (f, c, w, h) => {
    const px = new Uint8ClampedArray(w * h * 4);
    g.bindFramebuffer(g.FRAMEBUFFER, f);
    g.readPixels(0, 0, w, h, g.RGBA, g.UNSIGNED_BYTE, new Uint8Array(px.buffer));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    c.getContext('2d').putImageData(new ImageData(px, w, h), 0, 0);
  };
  /* wait until the GPU is done, so that reading back does not stall the page */
  async function settled() {
    if (!g.fenceSync) {
      g.flush();
      await wait(60);
      return;
    }
    const s = g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE, 0);
    g.flush();
    for (let i = 0; i < 250 && g && !g.isContextLost(); i++) {
      await wait(16);
      const q = g && g.clientWaitSync(s, 0, 0);
      if (q === g.ALREADY_SIGNALED || q === g.CONDITION_SATISFIED) break;
    }
    if (g) g.deleteSync(s);
  }
  /* draw a still off screen, let the GPU finish, then copy it to a plain 2D canvas */
  async function still(c, w, h, d, name, set) {
    w = Math.round(w * d);
    h = Math.round(h * d);
    if (!w || !h) return;
    const t = texture(w, h),
      f = target(t),
      u = use(name);
    set(u, w, h);
    draw(f, 0, 0, w, h);
    await settled();
    if (!g || g.isContextLost()) return;
    copy(f, c, w, h);
    g.deleteFramebuffer(f);
    g.deleteTexture(t);
    c.classList.add('in');
  }
  return {
    cv,
    start,
    rest: () => add('moon', 'bake', 'lit'),
    ready,
    use,
    texture,
    target,
    draw,
    copy,
    still,
    settled,
    get g() {
      return g;
    },
    lose() {
      g = null;
    },
  };
})();
