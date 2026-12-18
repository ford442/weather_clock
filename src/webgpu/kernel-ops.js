/**
 * One shader/kernel description, three executors.
 *
 * A *kernel* here is a plain JS function `(k, inputs) => outputs` written only
 * against the op vocabulary below (`k.add`, `k.smoothstep`, `k.select`, …). It
 * never touches GLSL, TSL, or typed arrays itself. The executor decides what
 * the ops produce:
 *
 * - `createJSOps()`   — plain numbers / `number[]` vectors. The CPU particle
 *   path and every unit test run kernels through this, so it is also the
 *   numerical reference the GPU paths are compared against.
 * - `createGLSLOps()` — GLSL ES 3 source. Each op appends one SSA statement
 *   (`vec3 _k12 = …;`) and returns its name, so a value reused ten times is
 *   computed once and the generated text stays linear in the kernel size.
 *   `ShaderMaterial`s on the native `WebGLRenderer` splice it into `main()`.
 * - `createTSLOps(tsl)` — Three.js TSL nodes for the WebGPU backend (render
 *   materials and compute). Takes the `three/tsl` module as an argument so the
 *   WebGL boot bundle never imports it.
 *
 * This is how #193's "single source of truth" landed: Three r181's
 * `WebGLRenderer` cannot consume TSL, and `WebGPURenderer` on its WebGL 2
 * backend cannot run the atmosphere's storage-texture compute and costs ~2×
 * the frame time (see docs/WEBGPU_ARCHITECTURE.md), so instead of one renderer
 * we keep one *description* and generate both shaders from it.
 *
 * Rules for kernel authors:
 * - Branch with `k.select(cond, a, b)` (both sides are evaluated). There is no
 *   `if`: GLSL, TSL, and JS must all compute the same thing.
 * - Numbers may be passed anywhere a scalar is expected; executors lift them.
 * - Vectors are built with `k.vec2/vec3` and read with `k.x/y/z`.
 * - Integer hashing (`k.hash`, `k.uadd`, `k.umul`) exists for particle seeds;
 *   the GLSL executor does not implement it (no GLSL kernel needs it).
 */

/** @typedef {any} KValue  A number/vector (JS), `{type, s}` (GLSL), or a TSL node. */

/**
 * @typedef {Object} KernelOps
 * @property {'js'|'glsl'|'tsl'} kind
 * @property {(n: number) => KValue} float
 * @property {(x: KValue, y: KValue) => KValue} vec2
 * @property {(x: KValue, y: KValue, z: KValue) => KValue} vec3
 * @property {(a: KValue, b: KValue) => KValue} add
 * @property {(a: KValue, b: KValue) => KValue} sub
 * @property {(a: KValue, b: KValue) => KValue} mul
 * @property {(a: KValue, b: KValue) => KValue} div
 * @property {(a: KValue, b: KValue) => KValue} min
 * @property {(a: KValue, b: KValue) => KValue} max
 * @property {(a: KValue, b: KValue) => KValue} pow
 * @property {(a: KValue, b: KValue) => KValue} mod
 * @property {(x: KValue, lo: KValue, hi: KValue) => KValue} clamp
 * @property {(a: KValue, b: KValue, t: KValue) => KValue} mix
 * @property {(e0: KValue, e1: KValue, x: KValue) => KValue} smoothstep
 * @property {(a: KValue) => KValue} sin
 * @property {(a: KValue) => KValue} cos
 * @property {(a: KValue) => KValue} abs
 * @property {(a: KValue) => KValue} sqrt
 * @property {(a: KValue) => KValue} exp
 * @property {(a: KValue) => KValue} fract
 * @property {(a: KValue) => KValue} floor
 * @property {(a: KValue, b: KValue) => KValue} dot
 * @property {(a: KValue) => KValue} length
 * @property {(a: KValue) => KValue} normalize
 * @property {(v: KValue) => KValue} x
 * @property {(v: KValue) => KValue} y
 * @property {(v: KValue) => KValue} z
 * @property {(a: KValue, b: KValue) => KValue} lt
 * @property {(a: KValue, b: KValue) => KValue} gt
 * @property {(a: KValue, b: KValue) => KValue} and
 * @property {(a: KValue, b: KValue) => KValue} or
 * @property {(cond: KValue, a: KValue, b: KValue) => KValue} select
 * @property {(seed: KValue) => KValue} hash  PCG hash of an unsigned seed → [0, 1).
 * @property {(a: KValue, b: KValue) => KValue} uadd  Unsigned 32-bit add (seeds).
 * @property {(a: KValue, b: number) => KValue} umul  Unsigned 32-bit multiply by a constant (seeds).
 */

// ---------------------------------------------------------------------------
// JS executor
// ---------------------------------------------------------------------------

/**
 * Same PCG hash as TSL's `hash()` (three/src/nodes/math/Hash.js), bit for bit,
 * so the CPU and GPU particle paths draw identical random sequences.
 * @param {number} seed  Interpreted as an unsigned 32-bit integer.
 * @returns {number} in [0, 1)
 */
export function pcgHash(seed) {
    const state = (Math.imul(seed >>> 0, 747796405) + 2891336453) >>> 0;
    const word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
    const result = ((word >>> 22) ^ word) >>> 0;
    return result * (1 / 2 ** 32);
}

/**
 * Lift a binary scalar function over scalars and small vectors (with scalar broadcast).
 * @param {(a: number, b: number) => number} fn
 * @returns {(a: KValue, b: KValue) => KValue}
 */
function jsBinary(fn) {
    return (a, b) => {
        if (typeof a === 'number' && typeof b === 'number') return fn(a, b);
        const n = Array.isArray(a) ? a.length : b.length;
        const out = new Array(n);
        for (let i = 0; i < n; i++) out[i] = fn(Array.isArray(a) ? a[i] : a, Array.isArray(b) ? b[i] : b);
        return out;
    };
}

/**
 * @param {(a: number) => number} fn
 * @returns {(a: KValue) => KValue}
 */
function jsUnary(fn) {
    return (a) => (typeof a === 'number' ? fn(a) : a.map(fn));
}

/**
 * @param {number} e0
 * @param {number} e1
 * @param {number} x
 */
function smoothstepScalar(e0, e1, x) {
    const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1);
    return t * t * (3 - 2 * t);
}

/** GLSL `mod`: x − y·floor(x/y) (differs from JS `%` for negatives). */
const glslMod = /** @param {number} a @param {number} b */ (a, b) => a - b * Math.floor(a / b);

/**
 * Plain-number executor. Scalars are numbers, vectors are arrays.
 * Booleans are JS booleans.
 * @returns {KernelOps}
 */
export function createJSOps() {
    /** @param {KValue} v @param {number} i */
    const comp = (v, i) => (typeof v === 'number' ? v : v[i]);
    return {
        kind: 'js',
        float: (n) => n,
        vec2: (x, y) => [x, y],
        vec3: (x, y, z) => [x, y, z],
        add: jsBinary((a, b) => a + b),
        sub: jsBinary((a, b) => a - b),
        mul: jsBinary((a, b) => a * b),
        div: jsBinary((a, b) => a / b),
        min: jsBinary(Math.min),
        max: jsBinary(Math.max),
        pow: jsBinary(Math.pow),
        mod: jsBinary(glslMod),
        clamp: (x, lo, hi) => jsBinary(Math.min)(jsBinary(Math.max)(x, lo), hi),
        mix: (a, b, t) => {
            if (typeof a === 'number' && typeof b === 'number' && typeof t === 'number') return a + (b - a) * t;
            const n = /** @type {number[]} */ ([a, b, t].find(Array.isArray)).length;
            const out = new Array(n);
            for (let i = 0; i < n; i++) {
                const ai = comp(a, i);
                out[i] = ai + (comp(b, i) - ai) * comp(t, i);
            }
            return out;
        },
        smoothstep: (e0, e1, x) => {
            if (typeof x === 'number' && typeof e0 === 'number' && typeof e1 === 'number') {
                return smoothstepScalar(e0, e1, x);
            }
            const n = /** @type {number[]} */ ([e0, e1, x].find(Array.isArray)).length;
            const out = new Array(n);
            for (let i = 0; i < n; i++) out[i] = smoothstepScalar(comp(e0, i), comp(e1, i), comp(x, i));
            return out;
        },
        sin: jsUnary(Math.sin),
        cos: jsUnary(Math.cos),
        abs: jsUnary(Math.abs),
        sqrt: jsUnary(Math.sqrt),
        exp: jsUnary(Math.exp),
        fract: jsUnary((a) => a - Math.floor(a)),
        floor: jsUnary(Math.floor),
        dot: (a, b) => {
            let sum = 0;
            for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
            return sum;
        },
        length: (a) => (typeof a === 'number' ? Math.abs(a) : Math.hypot(...a)),
        normalize: (a) => {
            const len = Math.hypot(...a);
            return a.map((/** @type {number} */ c) => (len > 0 ? c / len : 0));
        },
        x: (v) => v[0],
        y: (v) => v[1],
        z: (v) => v[2],
        lt: (a, b) => a < b,
        gt: (a, b) => a > b,
        and: (a, b) => a && b,
        or: (a, b) => a || b,
        select: (cond, a, b) => (cond ? a : b),
        hash: (seed) => pcgHash(seed),
        uadd: (a, b) => (a + b) >>> 0,
        umul: (a, b) => Math.imul(a >>> 0, b) >>> 0
    };
}

// ---------------------------------------------------------------------------
// GLSL executor
// ---------------------------------------------------------------------------

/** @typedef {'float'|'vec2'|'vec3'|'vec4'|'bool'} GLSLType */
/** @typedef {{type: GLSLType, s: string}} GLSLValue */

/**
 * Format a JS number as a GLSL float literal (`1` → `1.0`, negatives parenthesised).
 * @param {number} n
 */
export function glslFloat(n) {
    if (!Number.isFinite(n)) throw new Error(`kernel-ops: non-finite GLSL literal ${n}`);
    let text = String(n);
    if (!/[.e]/i.test(text)) text += '.0';
    return n < 0 ? `(${text})` : text;
}

/**
 * GLSL source executor. `statements` accumulates SSA lines; read it (or call
 * `emit()`) after the kernel ran. Inputs are bound with `input(name, type)`.
 * @param {{prefix?: string}} [options]
 * @returns {KernelOps & {statements: string[], input: (name: string, type: GLSLType) => GLSLValue, expr: (type: GLSLType, text: string) => GLSLValue, emit: (indent?: string) => string}}
 */
export function createGLSLOps({ prefix = '_k' } = {}) {
    /** @type {string[]} */
    const statements = [];
    let counter = 0;

    /** @param {KValue} v @returns {GLSLValue} */
    const lift = (v) => (typeof v === 'number' ? { type: 'float', s: glslFloat(v) } : v);
    /**
     * @param {GLSLType} type
     * @param {string} expr
     * @returns {GLSLValue}
     */
    const bind = (type, expr) => {
        const name = `${prefix}${counter++}`;
        statements.push(`${type} ${name} = ${expr};`);
        return { type, s: name };
    };
    /** @param {...GLSLValue} values @returns {GLSLType} */
    const widest = (...values) => {
        const vector = values.find((v) => v.type !== 'float' && v.type !== 'bool');
        return vector ? vector.type : 'float';
    };
    /** Promote a scalar to `type` (for builtins that need matching genTypes). */
    const promote = (/** @type {GLSLValue} */ v, /** @type {GLSLType} */ type) =>
        v.type === type || type === 'float' ? v.s : `${type}(${v.s})`;

    /** @param {string} op */
    const infix = (op) => (/** @type {KValue} */ a, /** @type {KValue} */ b) => {
        const la = lift(a);
        const lb = lift(b);
        return bind(widest(la, lb), `${la.s} ${op} ${lb.s}`);
    };
    /** @param {string} fn */
    const call1 = (fn) => (/** @type {KValue} */ a) => {
        const la = lift(a);
        return bind(la.type, `${fn}(${la.s})`);
    };
    /**
     * Two-argument builtin; scalars are promoted to the vector type so
     * `min(float, vec3)` / `pow(vec3, float)` never reach the compiler.
     * @param {string} fn
     */
    const call2 = (fn) => (/** @type {KValue} */ a, /** @type {KValue} */ b) => {
        const la = lift(a);
        const lb = lift(b);
        const type = widest(la, lb);
        return bind(type, `${fn}(${promote(la, type)}, ${promote(lb, type)})`);
    };
    const unsupported = (/** @type {string} */ name) => () => {
        throw new Error(`kernel-ops: '${name}' has no GLSL executor`);
    };

    return {
        kind: 'glsl',
        statements,
        input: (name, type) => ({ type, s: name }),
        // Bind a host-written expression (a texture fetch, a swizzle) once, as an SSA local.
        expr: (type, text) => bind(type, text),
        emit: (indent = '    ') => statements.map((line) => indent + line).join('\n'),
        float: (n) => lift(n),
        vec2: (x, y) => bind('vec2', `vec2(${lift(x).s}, ${lift(y).s})`),
        vec3: (x, y, z) => bind('vec3', `vec3(${lift(x).s}, ${lift(y).s}, ${lift(z).s})`),
        add: infix('+'),
        sub: infix('-'),
        mul: infix('*'),
        div: infix('/'),
        min: call2('min'),
        max: call2('max'),
        pow: call2('pow'),
        mod: call2('mod'),
        clamp: (x, lo, hi) => {
            const lx = lift(x);
            const llo = lift(lo);
            const lhi = lift(hi);
            const type = widest(lx, llo, lhi);
            // clamp(genType, float, float) is legal; a vector bound needs a vector x.
            return bind(type, `clamp(${promote(lx, type)}, ${llo.s}, ${lhi.s})`);
        },
        mix: (a, b, t) => {
            const la = lift(a);
            const lb = lift(b);
            const lt = lift(t);
            const type = widest(la, lb, lt);
            return bind(type, `mix(${promote(la, type)}, ${promote(lb, type)}, ${lt.s})`);
        },
        smoothstep: (e0, e1, x) => {
            const l0 = lift(e0);
            const l1 = lift(e1);
            const lx = lift(x);
            return bind(widest(l0, l1, lx), `smoothstep(${l0.s}, ${l1.s}, ${lx.s})`);
        },
        sin: call1('sin'),
        cos: call1('cos'),
        abs: call1('abs'),
        sqrt: call1('sqrt'),
        exp: call1('exp'),
        fract: call1('fract'),
        floor: call1('floor'),
        dot: (a, b) => bind('float', `dot(${lift(a).s}, ${lift(b).s})`),
        length: (a) => bind('float', `length(${lift(a).s})`),
        normalize: (a) => bind(lift(a).type, `normalize(${lift(a).s})`),
        x: (v) => bind('float', `${lift(v).s}.x`),
        y: (v) => bind('float', `${lift(v).s}.y`),
        z: (v) => bind('float', `${lift(v).s}.z`),
        lt: (a, b) => bind('bool', `${lift(a).s} < ${lift(b).s}`),
        gt: (a, b) => bind('bool', `${lift(a).s} > ${lift(b).s}`),
        and: (a, b) => bind('bool', `${lift(a).s} && ${lift(b).s}`),
        or: (a, b) => bind('bool', `${lift(a).s} || ${lift(b).s}`),
        select: (cond, a, b) => {
            const la = lift(a);
            const lb = lift(b);
            const type = widest(la, lb);
            return bind(type, `${lift(cond).s} ? ${promote(la, type)} : ${promote(lb, type)}`);
        },
        hash: unsupported('hash'),
        uadd: unsupported('uadd'),
        umul: unsupported('umul')
    };
}

// ---------------------------------------------------------------------------
// TSL executor
// ---------------------------------------------------------------------------

/**
 * TSL executor. Every op returns a node; the caller wires the outputs into a
 * node material (`colorNode`, `opacityNode`) or a compute `Fn`.
 * @param {typeof import('three/tsl')} tsl
 * @returns {KernelOps}
 */
export function createTSLOps(tsl) {
    // three's typings model most TSL helpers as narrow overloads; kernels are
    // dynamically typed by design, so the executor talks to TSL as `any`.
    const t = /** @type {any} */ (tsl);
    /** @param {KValue} v */
    const lift = (v) => (typeof v === 'number' ? t.float(v) : v);
    /** @param {KValue} v */
    const liftU = (v) => (typeof v === 'number' ? t.uint(v >>> 0) : v);
    return {
        kind: 'tsl',
        float: (n) => t.float(n),
        vec2: (x, y) => t.vec2(lift(x), lift(y)),
        vec3: (x, y, z) => t.vec3(lift(x), lift(y), lift(z)),
        add: (a, b) => lift(a).add(lift(b)),
        sub: (a, b) => lift(a).sub(lift(b)),
        mul: (a, b) => lift(a).mul(lift(b)),
        div: (a, b) => lift(a).div(lift(b)),
        min: (a, b) => t.min(lift(a), lift(b)),
        max: (a, b) => t.max(lift(a), lift(b)),
        pow: (a, b) => t.pow(lift(a), lift(b)),
        mod: (a, b) => t.mod(lift(a), lift(b)),
        clamp: (x, lo, hi) => t.clamp(lift(x), lift(lo), lift(hi)),
        mix: (a, b, tt) => t.mix(lift(a), lift(b), lift(tt)),
        smoothstep: (e0, e1, x) => t.smoothstep(lift(e0), lift(e1), lift(x)),
        sin: (a) => t.sin(lift(a)),
        cos: (a) => t.cos(lift(a)),
        abs: (a) => t.abs(lift(a)),
        sqrt: (a) => t.sqrt(lift(a)),
        exp: (a) => t.exp(lift(a)),
        fract: (a) => t.fract(lift(a)),
        floor: (a) => t.floor(lift(a)),
        dot: (a, b) => t.dot(a, b),
        length: (a) => t.length(lift(a)),
        normalize: (a) => t.normalize(a),
        x: (v) => v.x,
        y: (v) => v.y,
        z: (v) => v.z,
        lt: (a, b) => lift(a).lessThan(lift(b)),
        gt: (a, b) => lift(a).greaterThan(lift(b)),
        and: (a, b) => a.and(b),
        or: (a, b) => a.or(b),
        // `uniformFlow` makes ConditionalNode emit a ternary (`select()` in
        // WGSL) instead of an if/else block. Without it, a sub-expression shared
        // by both operands is first built inside one branch, cached, and then
        // read uninitialised by the other — the lit moon rendered black that way.
        // `.toVar()` then pins the result to an explicit, assigned local: a
        // uniform-flow select reused by several later expressions was otherwise
        // cached into a temp whose assignment three r181 never emitted (the rain
        // kernel's dial height read as garbage on the GPU, caught by the
        // precipitation parity test).
        select: (cond, a, b) => t.uniformFlow(t.select(cond, lift(a), lift(b))).toVar(),
        hash: (seed) => t.hash(liftU(seed)),
        uadd: (a, b) => liftU(a).add(liftU(b)),
        umul: (a, b) => liftU(a).mul(t.uint(b >>> 0))
    };
}

/**
 * Bind a kernel's declared inputs for the GLSL executor: every input becomes a
 * `{type, s: name}` value referencing a uniform/varying of that name.
 * @param {ReturnType<typeof createGLSLOps>} k
 * @param {Record<string, GLSLType>} inputs  name → GLSL type
 * @returns {Record<string, GLSLValue>}
 */
export function bindGLSLInputs(k, inputs) {
    /** @type {Record<string, GLSLValue>} */
    const bound = {};
    for (const [name, type] of Object.entries(inputs)) bound[name] = k.input(name, type);
    return bound;
}

/**
 * Render a uniform declaration block (`uniform vec3 uSunPosition;` …) for a
 * kernel's uniform spec.
 * @param {Record<string, {type: GLSLType}>} uniforms
 */
export function glslUniformDeclarations(uniforms) {
    return Object.entries(uniforms)
        .map(([name, spec]) => `uniform ${spec.type} ${name};`)
        .join('\n');
}
