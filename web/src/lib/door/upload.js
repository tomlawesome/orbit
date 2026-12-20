/*
 * A picture put on the GPU a band at a time, so the work fits beside the door's reveal.
 *
 * Put on the GPU whole, a big map stops the page's thread for 40-90 ms, and its mipmaps for 30-170 ms more: too long
 * for any frame, so until now nothing was put on the GPU during the reveal (chores.js: open). Here the texture is made
 * at its full size at once (empty, which is cheap), and the picture goes in a band of rows at a time, each band a soft
 * chore (chores.js: one a frame, from the moment the door is lit), each band's own small bitmap cut from the picture
 * off the page's thread while the one before waits its turn (never more than two at a time). The mipmaps come after
 * the last band, as an ordinary chore (after the reveal): until then the texture is drawable, its first level alone
 * (LINEAR). With ?holdreveal, where the browser ignores a cut picture's crop (cropHonoured, below), or off the page's
 * thread (chores.js: pace "none"), the picture is put on the GPU whole in one chore, its mipmaps with it, as before.
 */
/** @import { Tag } from "./chores.js" */
import { chore, note, holdReveal, unpaced } from "./chores.js";
import { flag } from "./settings.js";

/* a band to start from: about a megabyte (4096 wide: 64 rows; 2048: 128; 1024: 256), never under 16 rows; every band
   timed, and the rows halved after any that took over 4 ms (never doubled: a band doubled after a quick first one
   took 30-50 ms on the laptop in Edge, and the reveal dropped frames) */
const BYTES = 1 << 20, FEWEST = 16, SLOW = 4;
/** @type {ImageBitmapOptions} */
const CUT = { colorSpaceConversion: "none", premultiplyAlpha: "none" };
/* each texture's bands said in the console only with ?door3d (the console stays short otherwise) */
const say = () => !!flag("door3d");

/* whether this browser's WebGL honours a cut bitmap's crop when it is put on the GPU: a picture two rows high, its second
   row cut out and put on the GPU, and what the GPU holds read. Firefox (2026-10) puts the source's top rows in instead, so
   every band of a picture came out as its first rows: the install's planet drew as smooth violet stripes, the top of its
   map over and over (#4); a 2D canvas there honours the crop. Where it is not honoured the picture goes whole, as
   ?holdreveal sends it; asked once per context, and a probe that fails counts as not honoured.
   The GPU's texel is read by a vertex shader into a transform-feedback buffer, never by readPixels (a pixel read back is
   the test frames' sync: ADR-0002), and the buffer is read only once a fence says the GPU has finished with it, so the
   page never waits on the GPU for it. `run(fn)` is how the part that touches the GPU is run (the host's chore, so it takes
   its turn: uploadBanded); the bitmaps for it are made first, off the page's thread, and the wait for the fence is between
   chores */
/**
 * @typedef {object} Made what a crop probe put on the GPU, to be let go
 * @property {WebGLTexture} t
 * @property {WebGLBuffer} buf
 * @property {WebGLProgram} p
 * @property {WebGLShader[]} shaders
 * @property {WebGLSync | null} sync the fence behind the work
 * @property {WebGLFramebuffer} fb the probe's own framebuffer (a 1x1 renderbuffer)
 * @property {WebGLRenderbuffer} rb
 */
/** @type {WeakMap<WebGL2RenderingContext, Promise<boolean>>} */
const probes = new WeakMap();
const TF_VERT = `#version 300 es
uniform sampler2D t; out vec2 v;
void main(){ v = texelFetch(t, ivec2(0, 0), 0).rg; gl_Position = vec4(0.0); }`;
const TF_FRAG = `#version 300 es
precision mediump float; out vec4 o;
void main(){ o = vec4(0.0); }`;
/* the state a probe touches, taken and put back */
/** @param {WebGL2RenderingContext} gl @returns {() => void} */
function keepState(gl) {
  const was = { unit: gl.getParameter(gl.ACTIVE_TEXTURE), program: gl.getParameter(gl.CURRENT_PROGRAM), vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
    discard: gl.isEnabled(gl.RASTERIZER_DISCARD), fb: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) };
  gl.activeTexture(gl.TEXTURE0);
  const tex = gl.getParameter(gl.TEXTURE_BINDING_2D), tf = gl.getParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING), read = gl.getParameter(gl.COPY_READ_BUFFER_BINDING);
  return () => {
    if (!was.discard) gl.disable(gl.RASTERIZER_DISCARD);
    gl.useProgram(was.program); gl.bindVertexArray(was.vao);
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, tf); gl.bindBuffer(gl.COPY_READ_BUFFER, read);
    gl.bindTexture(gl.TEXTURE_2D, tex); gl.activeTexture(was.unit);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, was.fb);
  };
}
/* the bitmap put on the GPU and its first texel sent to a buffer: what was made, with a fence behind it. The draw goes to
   a framebuffer of its own: a draw with the screen's bound, even one that writes no pixel, makes Chromium show the
   canvas again, cleared, so a still page went black after it (#101) */
/** @param {WebGL2RenderingContext} gl @param {ImageBitmap} bitmap @returns {Made} */
function submitTexel(gl, bitmap) {
  const T = gl.TEXTURE_2D, B = gl.TRANSFORM_FEEDBACK_BUFFER;
  const restore = keepState(gl);
  /** @type {Made} */
  const made = { t: gl.createTexture(), buf: gl.createBuffer(), p: gl.createProgram(), shaders: [], sync: null, fb: gl.createFramebuffer(), rb: gl.createRenderbuffer() };
  try {
    for (const [type, src] of /** @type {[number, string][]} */ ([[gl.VERTEX_SHADER, TF_VERT], [gl.FRAGMENT_SHADER, TF_FRAG]])) {
      const x = /** @type {WebGLShader} */ (gl.createShader(type)); gl.shaderSource(x, src); gl.compileShader(x); gl.attachShader(made.p, x); made.shaders.push(x);
    }
    gl.transformFeedbackVaryings(made.p, ["v"], gl.SEPARATE_ATTRIBS);
    gl.linkProgram(made.p);
    if (!gl.getProgramParameter(made.p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(made.p) || "crop probe: no program");
    gl.bindTexture(T, made.t); gl.texImage2D(T, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.texParameteri(T, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(T, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindBuffer(B, made.buf); gl.bufferData(B, 8, gl.DYNAMIC_READ); gl.bindBufferBase(B, 0, made.buf);
    gl.bindRenderbuffer(gl.RENDERBUFFER, made.rb); gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 1, 1); gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, made.fb); gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, made.rb);
    gl.bindVertexArray(null); gl.useProgram(made.p); gl.uniform1i(gl.getUniformLocation(made.p, "t"), 0);
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS); gl.drawArrays(gl.POINTS, 0, 1); gl.endTransformFeedback();
    gl.bindBufferBase(B, 0, null);
    made.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return made;
  } catch (e) { letGo(gl, made); throw e; }
  finally { restore(); }
}
/** @param {WebGL2RenderingContext} gl @param {Made} made */
function letGo(gl, made) {
  if (made.sync) gl.deleteSync(made.sync);
  gl.deleteTexture(made.t); gl.deleteBuffer(made.buf); gl.deleteFramebuffer(made.fb); gl.deleteRenderbuffer(made.rb); for (const x of made.shaders) gl.deleteShader(x); gl.deleteProgram(made.p);
}
/* red and green of the texel, once the fence has passed (never waited for longer than the cap) */
/** @param {WebGL2RenderingContext} gl @param {Made} made @returns {Promise<Float32Array>} */
async function readTexel(gl, made) {
  try {
    for (const t0 = performance.now(); ;) {
      const s = gl.clientWaitSync(/** @type {WebGLSync} */ (made.sync), 0, 0);
      if (s === gl.ALREADY_SIGNALED || s === gl.CONDITION_SATISFIED) break;
      if (s === gl.WAIT_FAILED || performance.now() - t0 > 3000) throw new Error("crop probe: the GPU did not finish");
      await new Promise((r) => setTimeout(r, 4));
    }
    const restore = keepState(gl), out = new Float32Array(2);
    try { gl.bindBuffer(gl.COPY_READ_BUFFER, made.buf); gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out); } finally { restore(); }
    return out;
  } finally { letGo(gl, made); }
}
/**
 * @param {WebGL2RenderingContext} gl
 * @param {(fn: () => Made) => Made | Promise<Made>} [run] how the part that touches the GPU is run (the host's chore)
 * @returns {Promise<boolean>}
 */
export function cropHonoured(gl, run = (fn) => fn()) {
  let p = probes.get(gl);
  if (!p) probes.set(gl, (p = (async () => {
    const two = await createImageBitmap(new ImageData(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]), 1, 2), CUT);
    const row = await createImageBitmap(two, 0, 1, 1, 1, CUT); two.close?.();
    let rg;
    try { rg = await readTexel(gl, await run(() => submitTexel(gl, row))); } finally { row.close?.(); }
    const ok = rg[0] < 0.5 && rg[1] > 0.5;
    if (say() || !ok) note(`upload: a cut picture's crop ${ok ? "honoured" : "ignored on upload: pictures go whole"}`);
    return ok;
  })().catch(() => false)));
  return p;
}

/** @typedef {{ y: number, n: number, bm: ImageBitmap }} Band a band of rows: where it starts, how many, and its bitmap */

/** a bitmap put on the GPU in bands (soft chores, tagged tag), its mipmaps after (an ordinary chore) if mips. setup(gl,
    texture): the caller's own parameters (wrap modes), set when the texture is made; after(gl, texture): set with the
    mipmaps (anisotropy); drawable(texture): called once the last band is in (the first level whole, no mipmaps yet);
    keep: the bitmap is not closed at the end (another context still wants it); name: for the console. Resolves with
    the texture once its mipmaps are made (without mips: once the last band is in)
 * @typedef {object} UploadOptions
 * @property {number} [internal] the texture's internal format (default RGBA8)
 * @property {number} [format] (default RGBA)
 * @property {number} [type] (default UNSIGNED_BYTE)
 * @property {Tag} [tag]
 * @property {boolean} [mips]
 * @property {(gl: WebGL2RenderingContext, texture: WebGLTexture) => void} [setup]
 * @property {(gl: WebGL2RenderingContext, texture: WebGLTexture) => void} [after]
 * @property {(texture: WebGLTexture) => void} [drawable]
 * @property {boolean} [keep]
 * @property {string} [name]
 * @param {WebGL2RenderingContext} gl
 * @param {ImageBitmap} bitmap
 * @param {UploadOptions} [options]
 * @returns {Promise<WebGLTexture>}
 */
export function uploadBanded(gl, bitmap, { internal = gl.RGBA8, format = gl.RGBA, type = gl.UNSIGNED_BYTE, tag = "", mips = true, setup, after, drawable, keep = false, name = "map" } = {}) {
  const T = gl.TEXTURE_2D, w = bitmap.width, h = bitmap.height;
  /** @param {WebGLTexture} t */
  const params = (t) => {
    gl.texParameteri(T, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(T, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    setup?.(gl, t);
  };
  /** @param {WebGLTexture} t */
  const levels = (t) => {
    gl.bindTexture(T, t); gl.generateMipmap(T);
    gl.texParameteri(T, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    after?.(gl, t);
  };
  /* a texture made for a picture whose upload then failed is let go before the failure is reported, so none is left alive
     for a picture that will never be drawn (a lost context: nothing to delete) */
  /** @param {WebGLTexture | null} t */
  const drop = (t) => { if (t) try { gl.deleteTexture(t); } catch { /* fine */ } };
  /* each chore's first step: a context lost while the chore waited its turn (the world let go, #101) fails the upload
     before any GPU call, the guard the WebGL context-loss guidance asks for */
  const alive = () => { if (gl.isContextLost()) throw new Error(`upload: ${name}: the context was lost`); };
  /* whole, in one ordinary chore, its mipmaps with it: with ?holdreveal, where a cut picture's crop is not honoured, or
     in a queue with no page to keep moving (chores.js: pace) */
  const whole = () => chore(() => {
    try { alive(); } catch (e) { if (!keep) bitmap.close?.(); throw e; }
    const t = gl.createTexture(); gl.bindTexture(T, t);
    try {
      gl.texImage2D(T, 0, internal, format, type, bitmap);
      params(t);
      if (mips) levels(t);
    } catch (e) { drop(t); if (!keep) bitmap.close?.(); throw e; }
    if (!keep) bitmap.close?.();
    drawable?.(t);
    return t;
  }, 60, tag);
  if (holdReveal() || unpaced()) return whole();
  /* (the probe's GPU part is a chore of its own, once a context: it takes its turn like a band, and not before the chores may run) */
  return cropHonoured(gl, (fn) => chore(fn, 0, tag, { soft: true })).then((ok) => (ok ? inBands() : whole()));
  function inBands() {
    let /** @type {WebGLTexture | null} */ t = null;
    /* (the texture made with the first band) */
    const bind = () => {
      if (!t) {
        t = gl.createTexture(); gl.bindTexture(T, t);
        gl.texImage2D(T, 0, internal, w, h, 0, format, type, null);
        params(t);
      } else gl.bindTexture(T, t);
    };
    const bandsIn = bandsInto(gl, bitmap, 0, bind, { format, type, tag, name, keep, alive }).then(() => {
      /* (t is set by the first band put in, in bind(), a closure; the checker narrows it to null here) */
      drawable?.(/** @type {WebGLTexture} */ (/** @type {unknown} */ (t)));
      return /** @type {WebGLTexture} */ (/** @type {unknown} */ (t));
    }, (e) => { drop(t); throw e; });
    return mips ? bandsIn.then((tx) => chore(() => { try { alive(); levels(tx); } catch (e) { drop(tx); throw e; } return tx; }, 60, tag)) : bandsIn;
  }
}

/** a picture's rows put into one level of a texture a band at a time, each band a soft chore (bind(): the texture bound,
    made with the first band if the caller makes it then); the bitmap closed at the end unless keep. Resolves once the
    last band is in
 * @param {WebGL2RenderingContext} gl @param {ImageBitmap} bitmap @param {number} level
 * @param {() => void} bind
 * @param {{ format: number, type: number, tag: Tag, name: string, keep: boolean, alive: () => void }} o
 * @returns {Promise<void>}
 */
function bandsInto(gl, bitmap, level, bind, { format, type, tag, name, keep, alive }) {
  const T = gl.TEXTURE_2D, w = bitmap.width, h = bitmap.height;
  let rows = Math.min(h, Math.max(FEWEST, Math.floor(BYTES / (w * 4)))), bands = 0, longest = 0, firstCut = 0, firstBand = 0;
  /* (seen once on the laptop in Firefox and not again: a first band of 1012 ms, with the browser's warning that a
     texture made empty is cleared on its first partial upload; every other run cleared in 0-1 ms. Said with the
     bands: how long the first band's own bitmap took to come and how long its copy took, to tell a deferred decode
     from a slow clear if it is ever seen again) */
  /* a band's own bitmap, cut from the picture (off the page's thread) */
  /** @param {number} y @returns {Promise<Band>} */
  const cut = (y) => {
    const n = Math.min(rows, h - y), c0 = performance.now(), p = createImageBitmap(bitmap, 0, y, w, n, CUT).then((bm) => { if (!y) firstCut = performance.now() - c0; return { y, n, bm }; });
    /* (a cut that fails is said where it is waited for, not before) */
    p.catch(() => {});
    return p;
  };
  /* a band put in, in its own soft chore; how long the copy took (ms) */
  /** @param {Band} band @returns {Promise<number>} */
  const put = ({ y, n, bm }) => chore(() => {
    alive();
    bind();
    const t0 = performance.now();
    gl.texSubImage2D(T, level, 0, y, w, n, format, type, bm);
    return performance.now() - t0;
  }, 0, tag, { soft: true }).finally(() => bm.close?.());
  return (async () => {
    /** @type {Promise<Band> | null} */ let next = cut(0);
    try {
      for (;;) {
        /** @type {Band} */ const band = await next;
        /* the next band's bitmap cut while this one waits its turn */
        /** @type {number} */ const end = band.y + band.n;
        next = end < h ? cut(end) : null;
        const ms = await put(band);
        if (!bands++) firstBand = ms;
        if (ms > SLOW) rows = Math.max(FEWEST, rows >> 1);
        longest = Math.max(longest, ms);
        if (!next) break;
      }
    } catch (e) {
      next?.then((b) => b.bm.close?.(), () => {});
      throw e;
    } finally {
      if (!keep) bitmap.close?.();
    }
    if (say()) note(`upload: ${name} ${w}x${h}${level ? ` (level ${level})` : ""} in ${bands} bands, longest ${longest.toFixed(1)} ms (the first: cut ${firstCut.toFixed(0)} ms, copied ${firstBand.toFixed(1)})`);
  })();
}

/* ── a map whose smaller sizes come ready-made (#148) ──────────────────────
   The standard pattern, progressive texture streaming: the texture's storage made at once for the largest size this
   screen fetches (texStorage2D, every level), the smallest size put into its own level first, whole (a 512-wide
   picture: a frame-sized chore), the levels below it made from it by the one generateMipmap the map ever has (from the
   smallest: TEXTURE_BASE_LEVEL set to it for the call), and the texture drawn at once, held to that level by
   TEXTURE_MIN_LOD. Each larger size then lands in its own level (in bands where the crop is honoured, as uploadBanded;
   whole otherwise), and the texture's least level of detail is eased down to it over EASE ms (easeLevels, called by
   whoever draws, before each frame), so a sharper size comes in as a sharpening, never a jump; a chore sets the last
   value when the ease is over, whether anything was drawn or not. A map no one is looking at yet (the live door's, whose canvas
   is not on the page until every map is in) is given `jump`: each size is the level's value at once, with no ease and no wait
   (#162: progressive loading's transition is for a visible surface only) */
const EASE = 1000;
/* the pause before a dropped larger size is asked for once more, ms */
const RETRY = 1500;
/** @typedef {{ t: WebGLTexture, from: number, to: number, at: number }} Ease a texture's least level easing down */
/** @type {WeakMap<WebGL2RenderingContext, Set<Ease>>} */
const easing = new WeakMap();
/** @param {Ease} e @param {number} now */
const easeAt = (e, now) => { const k = Math.min(1, Math.max(0, (now - e.at) / EASE)); return e.from + (e.to - e.from) * k * k * (3 - 2 * k); };
/** the eases under way on this context, each texture's least level set to where it is now: called before a frame is
    drawn (it binds on unit 0 and leaves nothing bound there; every draw binds its own maps after) @param {WebGL2RenderingContext} gl */
export function easeLevels(gl) {
  const set = easing.get(gl);
  if (!set?.size || gl.isContextLost()) return;
  const now = performance.now(), T = gl.TEXTURE_2D;
  gl.activeTexture(gl.TEXTURE0);
  for (const e of set) {
    if (!gl.isTexture(e.t)) { set.delete(e); continue; }
    gl.bindTexture(T, e.t); gl.texParameterf(T, gl.TEXTURE_MIN_LOD, easeAt(e, now));
  }
  gl.bindTexture(T, null);
}
/** @typedef {{ url: string, w: number, h: number }} Size one size of a map: where it is, and its width and height */
/**
 * @typedef {object} SizedOptions
 * @property {(url: string) => Promise<ImageBitmap>} decode the picture at an address, decoded (chores.js: fetchBitmap)
 * @property {Tag} [tag] the first size's chore and the eases' (default "")
 * @property {Tag} [more] the larger sizes' chores (default: tag)
 * @property {string} [name]
 * @property {(gl: WebGL2RenderingContext, texture: WebGLTexture) => void} [setup] the caller's own parameters (wrap modes)
 * @property {(gl: WebGL2RenderingContext, texture: WebGLTexture) => void} [after] and the rest (anisotropy)
 * @property {() => boolean} [gone] the caller is taken down: no larger size is asked for or put in after it says so
 * @property {boolean} [jump] a larger size takes effect at once, with no ease and no wait for one (default false: for a map
 *   whose canvas is on the page; the live door's is not until all its maps are in)
 */
/**
 * A map's sizes (largest first, each the next level of the texture: level i is floor(w0 / 2^i) wide) put on the GPU
 * smallest first. `first`: resolves with the texture once the smallest size is in and it may be drawn; `more()`: then
 * each larger size in turn, resolving once the last is in and its ease over (at once with `jump`; never rejecting: a size that fails, or whose
 * bitmap is not exactly the size of the level it goes into (a build fault: refused, never resized), leaves the texture as
 * sharp as it was, and says so with console.warn)
 * @param {WebGL2RenderingContext} gl
 * @param {Size[]} sizes
 * @param {SizedOptions} options
 * @returns {{ first: Promise<WebGLTexture | null>, more: () => Promise<void> }} (first: null once gone)
 */
export function uploadSized(gl, sizes, { decode, tag = "", more: moreTag = tag, name = "map", setup, after, gone = () => false, jump = false }) {
  const T = gl.TEXTURE_2D, s = sizes.length - 1, top = sizes[0];
  const levels = Math.floor(Math.log2(Math.max(top.w, top.h))) + 1;
  const alive = () => { if (gl.isContextLost()) throw new Error(`upload: ${name}: the context was lost`); };
  /** @param {ImageBitmap} bm @param {Size} z @param {number} k */
  const fits = (bm, z, k) => {
    /* the level the GPU holds, not only the size the list declares: WebGL does not throw for a bitmap that is not its
       level's size, it uploads nothing (too large) or fills a corner (too small); refused here, by the route a failed size takes */
    const w = Math.max(1, top.w >> k), h = Math.max(1, top.h >> k);
    if (bm.width !== w || bm.height !== h) throw new Error(`upload: ${name}: ${bm.width}x${bm.height} where ${w}x${h} was expected (level ${k}, listed as ${z.w}x${z.h}; tools/map-sizes.py)`);
  };
  /** @type {WebGLTexture | null} */
  let t = null;
  /* (stopped before it is in: nothing put on the GPU, and null for the texture) */
  const first = decode(sizes[s].url).then((bm) => (gone() ? (bm.close?.(), null) : chore(() => {
    if (gone()) { bm.close?.(); return null; }
    try {
      alive(); fits(bm, sizes[s], s);
      t = gl.createTexture(); gl.bindTexture(T, t);
      gl.texStorage2D(T, levels, gl.RGBA8, top.w, top.h);
      gl.texSubImage2D(T, s, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bm);
      /* the levels below the smallest size, made from it: the one generateMipmap, on the smallest */
      gl.texParameteri(T, gl.TEXTURE_BASE_LEVEL, s); gl.generateMipmap(T); gl.texParameteri(T, gl.TEXTURE_BASE_LEVEL, 0);
      if (s) gl.texParameterf(T, gl.TEXTURE_MIN_LOD, s);
      gl.texParameteri(T, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(T, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      setup?.(gl, t); after?.(gl, t);
      if (say()) note(`upload: ${name} ${sizes[s].w}x${sizes[s].h} first, of ${s + 1} sizes up to ${top.w}x${top.h}`);
      return t;
    } catch (e) { if (t) try { gl.deleteTexture(t); } catch { /* a lost context */ } t = null; throw e; }
    finally { bm.close?.(); }
  }, 0, tag, { soft: true })));
  /* the texture eased to a level from wherever it is now; a chore puts the last value in once the ease is over */
  /** @param {WebGLTexture} tx @param {number} to @returns {Promise<void>} */
  const ease = (tx, to) => {
    let set = easing.get(gl);
    if (!set) easing.set(gl, (set = new Set()));
    const now = performance.now();
    let from = to + 1;
    for (const e of set) if (e.t === tx) { from = easeAt(e, now); set.delete(e); }
    /** @type {Ease} */
    const e = { t: tx, from, to, at: now };
    set.add(e);
    return new Promise((r) => setTimeout(r, EASE)).then(() => chore(() => {
      if (!set.has(e)) return;
      set.delete(e);
      if (gl.isContextLost() || !gl.isTexture(tx)) return;
      gl.bindTexture(T, tx); gl.texParameterf(T, gl.TEXTURE_MIN_LOD, to || -1000);
    }, 0, tag, { soft: true }));
  };
  /* the texture's least level put at once, with no ease: a chore (the context may be lost, or the texture given back, by then) */
  /** @param {WebGLTexture} tx @param {number} to @returns {Promise<void>} */
  const land = (tx, to) => chore(() => {
    if (gone() || gl.isContextLost() || !gl.isTexture(tx)) return;
    gl.bindTexture(T, tx); gl.texParameterf(T, gl.TEXTURE_MIN_LOD, to || -1000);
  }, 0, tag, { soft: true });
  const more = () => first.then(async (tx) => {
    if (!tx) return;
    let k = s - 1;
    try {
      for (; k >= 0; k--) {
        if (gone()) return;
        /* a download that dropped is asked for once more, a moment later (the door's and the flight's retry of a smallest
           size, voyage.js: warm); if that drops too, the size it has is kept (below) */
        const bm = await decode(sizes[k].url).catch(async () => { await new Promise((r) => setTimeout(r, RETRY)); return gone() ? null : decode(sizes[k].url); });
        if (!bm) return;
        if (gone()) { bm.close?.(); return; }
        try { fits(bm, sizes[k], k); } catch (e) { bm.close?.(); throw e; }
        const level = k;
        /* (stopped part-way: the texture is someone else's to give back, never bound again here) */
        const bind = () => { if (gone()) throw new Error(`upload: ${name}: stopped`); gl.bindTexture(T, tx); };
        if (holdReveal() || unpaced() || !(await cropHonoured(gl, (fn) => chore(fn, 0, moreTag, { soft: true })))) {
          await chore(() => { try { alive(); bind(); gl.texSubImage2D(T, level, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bm); } finally { bm.close?.(); } }, 60, moreTag);
        } else await bandsInto(gl, bm, level, bind, { format: gl.RGBA, type: gl.UNSIGNED_BYTE, tag: moreTag, name, keep: false, alive });
        if (gone()) return;
        if (say()) note(`upload: ${name} ${sizes[k].w}x${sizes[k].h} in${jump ? "" : `, eased in over ${EASE / 1000} s`}`);
        /* (a larger size's ease is not waited for; a chore of it that throws is let go, the level as it was) */
        if (jump) await land(tx, k).catch(() => {});
        else if (k) ease(tx, k).catch(() => {}); else await ease(tx, 0);
      }
    } catch (e) { if (!gone()) console.warn(`orbit: ${name} stays at ${sizes[k + 1]?.w ?? "its smallest"} wide`, e); }
  });
  return { first, more };
}
