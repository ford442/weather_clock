/**
 * Runs the precipitation kernels (`kernels.js`) on the CPU with the JS
 * executor of `webgpu/kernel-ops.js`, over plain `Float32Array`s. This is the
 * WebGL path; `gpu-executor.js` runs the very same kernels as TSL compute.
 *
 * Pure: no Three.js import.
 */
import { createJSOps } from '../../webgpu/kernel-ops.js';
import { rainInitKernel, rainStepKernel, snowInitKernel, snowStepKernel, splashStepKernel } from './kernels.js';

const k = createJSOps();

/**
 * @typedef {Object} CpuParticles
 * @property {Float32Array} positions  xyz per particle.
 * @property {Float32Array} velocities  xyz per particle.
 * @property {number} seed  uint32 per-system seed.
 * @property {number} frame  Step counter (uint32); 0 is reserved for init.
 */

/**
 * @param {number} count
 * @param {number} seed
 * @returns {CpuParticles}
 */
export function createCpuParticles(count, seed) {
    return {
        positions: new Float32Array(count * 3),
        velocities: new Float32Array(count * 3),
        seed: seed >>> 0,
        frame: 0
    };
}

/**
 * @param {CpuParticles} store
 * @param {number} i
 * @param {import('./kernels.js').ParticleState} s
 */
function write(store, i, s) {
    const i3 = i * 3;
    store.positions[i3] = s.px;
    store.positions[i3 + 1] = s.py;
    store.positions[i3 + 2] = s.pz;
    store.velocities[i3] = s.vx;
    store.velocities[i3 + 1] = s.vy;
    store.velocities[i3 + 2] = s.vz;
}

/**
 * @param {CpuParticles} store
 * @param {number} i
 * @returns {import('./kernels.js').ParticleState}
 */
function read(store, i) {
    const i3 = i * 3;
    return {
        px: store.positions[i3],
        py: store.positions[i3 + 1],
        pz: store.positions[i3 + 2],
        vx: store.velocities[i3],
        vy: store.velocities[i3 + 1],
        vz: store.velocities[i3 + 2]
    };
}

/**
 * @param {CpuParticles} store
 * @param {'rain'|'snow'} kind
 * @param {import('./kernels.js').PrecipitationBounds} bounds
 */
export function initParticlesCPU(store, kind, bounds) {
    const kernel = kind === 'rain' ? rainInitKernel : snowInitKernel;
    const count = store.positions.length / 3;
    for (let i = 0; i < count; i++) {
        write(store, i, kernel(k, { index: i, seed: store.seed, frame: 0 }, bounds));
    }
    store.frame = 0;
}

/**
 * Step `count` drops. `onSplash(index, x, y, z)` is called for each dial hit.
 * @param {CpuParticles} store
 * @param {number} count
 * @param {{dt: number, windX: number, windZ: number}} params
 * @param {import('./kernels.js').PrecipitationBounds} bounds
 * @param {import('./kernels.js').SundialCollider} collider
 * @param {((index: number, x: number, y: number, z: number) => void)|null} [onSplash]
 */
export function stepRainCPU(store, count, params, bounds, collider, onSplash = null) {
    store.frame = (store.frame + 1) >>> 0;
    const ids = { index: 0, seed: store.seed, frame: store.frame };
    const inputs = { state: read(store, 0), ids, dt: params.dt, windX: params.windX, windZ: params.windZ };
    for (let i = 0; i < count; i++) {
        ids.index = i;
        inputs.state = read(store, i);
        const out = rainStepKernel(k, inputs, bounds, collider);
        write(store, i, out);
        // The drop has already respawned; report where it struck.
        if (out.splash && onSplash) onSplash(i, out.hitX, out.surfaceY, out.hitZ);
    }
}

/**
 * @param {CpuParticles} store
 * @param {number} count
 * @param {{dt: number, windX: number, windZ: number, time: number}} params
 * @param {import('./kernels.js').PrecipitationBounds} bounds
 */
export function stepSnowCPU(store, count, params, bounds) {
    store.frame = (store.frame + 1) >>> 0;
    const ids = { index: 0, seed: store.seed, frame: store.frame };
    const inputs = {
        state: read(store, 0),
        ids,
        dt: params.dt,
        windX: params.windX,
        windZ: params.windZ,
        time: params.time
    };
    for (let i = 0; i < count; i++) {
        ids.index = i;
        inputs.state = read(store, i);
        write(store, i, snowStepKernel(k, inputs, bounds));
    }
}

/**
 * A parked splash pool.
 * @param {number} count
 * @param {number} parkedY
 * @returns {{positions: Float32Array, life: Float32Array}}
 */
export function createCpuSplashes(count, parkedY) {
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) positions[i * 3 + 1] = parkedY;
    return { positions, life: new Float32Array(count) };
}

/**
 * @param {Float32Array} positions  xyz per splash.
 * @param {Float32Array} life  0…1 per splash.
 * @param {number} dt
 * @returns {boolean} whether any splash was alive (buffers changed).
 */
export function stepSplashCPU(positions, life, dt) {
    let changed = false;
    for (let i = 0; i < life.length; i++) {
        if (life[i] <= 0) continue;
        const out = splashStepKernel(k, { life: life[i], py: positions[i * 3 + 1], dt });
        life[i] = out.life;
        positions[i * 3 + 1] = out.py;
        changed = true;
    }
    return changed;
}
