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
        stepParticles(buffers, count, windX, windZ, dt, options) {
            stepParticlesJS(buffers.positions, buffers.velocities, buffers.offsets, count, windX, windZ, dt, options);
        },
        allocateForecastBuffer: createJSForecastBuffer,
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
