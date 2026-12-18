import {
    FORECAST_PRIMITIVE_STRIDE,
    NATIVE_KERNELS,
    generateCloudNoiseJS,
    generateForecastPrimitivesJS,
    stepParticlesJS
} from './js-kernels.js';

// JavaScript is the kernel source of truth (#152). This module is on the boot
// graph and therefore carries no WASM loader: the experimental WASM runtime
// lives in ./wasm-runtime.js and is reachable only from the benchmarks
// (`native/benchmark.mjs`, and `?nativeBenchmark=1` in a browser). See
// docs/WASM_EXPERIMENT.md.

export const ALL_KERNELS = Object.freeze(Object.values(NATIVE_KERNELS));
let activeRuntime = createJSRuntime();

/**
 * @param {number} count
 * @param {number} positionStride
 */
export function createJSAllocation(count, positionStride) {
    return {
        backend: 'js',
        positions: new Float32Array(count * positionStride),
        velocities: new Float32Array(count * 3),
        offsets: new Float32Array(count),
        disposed: false,
        dispose() {
            this.disposed = true;
        }
    };
}

/** @param {number} capacity */
export function createJSForecastBuffer(capacity) {
    return {
        backend: 'js',
        capacity,
        values: new Float32Array(capacity * FORECAST_PRIMITIVE_STRIDE),
        disposed: false,
        dispose() {
            this.disposed = true;
        }
    };
}

/** @param {unknown} [error] */
export function createJSRuntime(error = null) {
    const backends = Object.fromEntries(ALL_KERNELS.map((kernel) => [kernel, 'js']));
    return {
        backend: 'js',
        backends,
        error,
        isEnabled() {
            return false;
        },
        generateCloudNoise: generateCloudNoiseJS,
        allocateParticleBuffers: createJSAllocation,
        /**
         * @param {{positions: Float32Array, velocities: Float32Array, offsets: Float32Array}} buffers
         * @param {number} count
         * @param {number} windX
         * @param {number} windZ
         * @param {number} dt
         * @param {import('./js-kernels.js').StepParticlesOptions} [options]
         */
        stepParticles(buffers, count, windX, windZ, dt, options) {
            stepParticlesJS(buffers.positions, buffers.velocities, buffers.offsets, count, windX, windZ, dt, options);
        },
        allocateForecastBuffer: createJSForecastBuffer,
        /**
         * @param {{values: Float32Array}} buffer
         * @param {import('./js-kernels.js').ForecastPrimitiveInputs} [inputs]
         */
        generateForecastPrimitives(buffer, inputs) {
            return generateForecastPrimitivesJS(buffer.values, inputs);
        }
    };
}

/**
 * Install a runtime for every system created afterwards. Only the benchmark
 * path (wasm-runtime.js) and tests call this.
 * @param {ReturnType<typeof createJSRuntime>} runtime
 */
export function setNativeRuntime(runtime) {
    activeRuntime = runtime;
}

export function getNativeRuntime() {
    return activeRuntime;
}

export function resetNativeRuntimeForTests() {
    activeRuntime = createJSRuntime();
}
