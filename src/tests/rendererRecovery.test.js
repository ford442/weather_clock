// Context/device loss across the real animation loop: setupRendererRecovery()
// driving an AnimationController whose per-frame work is stubbed out.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnimationController } from '../animation.js';
import { setupRendererRecovery } from '../rendering.js';
import { t } from '../i18n/strings.js';

// The loop imports the DOM facade, which needs a document at import time. Its
// functions are only reached from update(), which is stubbed here.
vi.mock('../ui.js', () => ({}));

/** Let settled promise chains run (and let vitest catch unhandled rejections). */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** @type {{setItem: any, getItem: any, removeItem: any}} */
let storage;
/** @type {any} */
let reload;

beforeEach(() => {
    let frameId = 0;
    storage = { setItem: vi.fn(), getItem: vi.fn(() => null), removeItem: vi.fn() };
    reload = vi.fn();
    vi.stubGlobal('window', { innerWidth: 800, innerHeight: 600, location: { reload } });
    vi.stubGlobal('sessionStorage', storage);
    vi.stubGlobal(
        'requestAnimationFrame',
        vi.fn(() => ++frameId)
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    for (const level of /** @type {const} */ (['info', 'warn', 'error'])) {
        vi.spyOn(console, level).mockImplementation(() => {});
    }
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

/** A running loop plus everything the recovery code may touch, recording call order. */
function makeApp({ isWebGPU = false, backend = undefined } = {}) {
    /** @type {string[]} */
    const calls = [];
    const animationController = new AnimationController(/** @type {any} */ ({}), /** @type {any} */ ({}), {});
    animationController.update = vi.fn();
    /** @param {string} name */
    const step = (name) =>
        vi.fn(() => {
            // Every rebuild step has to happen while the loop is still stopped.
            expect(animationController.isRunning).toBe(false);
            calls.push(name);
        });
    const canvas = new EventTarget();
    const renderer = {
        domElement: canvas,
        backend,
        resetState: step('resetState'),
        setSize: step('renderer.setSize')
    };
    const pipeline = { setSize: step('pipeline.setSize') };
    const gpuTimer = { handleContextRestored: step('gpuTimer') };
    const atmosphere = { handleContextRestored: step('atmosphere') };
    const showToast = vi.fn();
    const scene3d = /** @type {any} */ ({ renderer, pipeline, gpuTimer, atmosphere, isWebGPU });
    const dispose = setupRendererRecovery(scene3d, animationController, { showToast });
    animationController.start({ getDelta: () => 0.016 }, { update: () => {} });

    const lose = () => {
        const event = new Event('webglcontextlost', { cancelable: true });
        canvas.dispatchEvent(event);
        return event;
    };
    const restore = () => canvas.dispatchEvent(new Event('webglcontextrestored'));
    return {
        animationController,
        renderer,
        pipeline,
        gpuTimer,
        atmosphere,
        showToast,
        calls,
        canvas,
        dispose,
        lose,
        restore
    };
}

describe('WebGL context loss', () => {
    it('suspends the loop and asks the browser to restore the context', () => {
        const app = makeApp();
        expect(app.animationController.isRunning).toBe(true);

        const event = app.lose();

        expect(event.defaultPrevented).toBe(true);
        expect(app.animationController.isRunning).toBe(false);
        expect(cancelAnimationFrame).toHaveBeenCalled();
        // Coming back to the tab while the context is still gone must not restart rendering.
        app.animationController.suspend('visibility');
        app.animationController.resume('visibility');
        expect(app.animationController.isRunning).toBe(false);
    });

    it('rebuilds renderer and pipeline state, in order, before resuming', () => {
        const app = makeApp();
        app.lose();

        app.restore();

        expect(app.calls).toEqual(['resetState', 'renderer.setSize', 'pipeline.setSize', 'gpuTimer', 'atmosphere']);
        expect(app.renderer.setSize).toHaveBeenCalledWith(800, 600);
        expect(app.pipeline.setSize).toHaveBeenCalledWith(800, 600);
        expect(app.animationController.isRunning).toBe(true);
        expect(app.showToast).not.toHaveBeenCalled();
    });

    it('stays stopped if another suspension is still active at restore time', () => {
        const app = makeApp();
        app.lose();
        app.animationController.suspend('timelapse');

        app.restore();

        expect(app.animationController.isRunning).toBe(false);
        app.animationController.resume('timelapse');
        expect(app.animationController.isRunning).toBe(true);
    });

    it('ignores a restore that no loss preceded', () => {
        const app = makeApp();
        app.animationController.stop();
        app.restore();
        expect(app.calls).toEqual([]);
        expect(app.animationController.isRunning).toBe(false);
    });

    it.each(['resetState', 'renderer.setSize', 'pipeline.setSize', 'gpuTimer', 'atmosphere'])(
        'reports a failure in %s, stays suspended, and recovers on the next restore',
        (failing) => {
            const app = makeApp();
            const targets = {
                resetState: app.renderer.resetState,
                'renderer.setSize': app.renderer.setSize,
                'pipeline.setSize': app.pipeline.setSize,
                gpuTimer: app.gpuTimer.handleContextRestored,
                atmosphere: app.atmosphere.handleContextRestored
            };
            const error = new Error(`${failing} failed`);
            targets[/** @type {keyof typeof targets} */ (failing)].mockImplementationOnce(() => {
                throw error;
            });
            app.lose();

            app.restore();

            expect(app.animationController.isRunning).toBe(false);
            expect(app.showToast).toHaveBeenCalledExactlyOnceWith(t('graphicsRecoveryFailed'), 'error', 8000);
            expect(console.error).toHaveBeenCalledWith(expect.stringContaining('restoration failed'), error);

            app.lose();
            app.restore();
            expect(app.animationController.isRunning).toBe(true);
        }
    );

    it('touches nothing once disposed, even with a loss outstanding', () => {
        const app = makeApp();
        app.lose();
        app.dispose();

        app.restore();
        const late = app.lose();

        expect(app.calls).toEqual([]);
        expect(late.defaultPrevented).toBe(false);
        expect(app.animationController.isRunning).toBe(false);
    });
});

describe('WebGPU device loss', () => {
    /** @param {Promise<{message?: string}>} lost */
    const webgpuApp = (lost) => makeApp({ isWebGPU: true, backend: { device: { lost } } });

    /** A `device.lost` promise the test resolves when it likes. */
    function pendingLoss() {
        /** @type {(info: {message?: string}) => void} */
        let lose = () => {};
        const lost = new Promise((resolve) => {
            lose = resolve;
        });
        return { lost, lose };
    }

    it('suspends and requests the WebGL fallback exactly once', async () => {
        const { lost, lose } = pendingLoss();
        const app = webgpuApp(lost);

        lose({ message: 'GPU reset' });
        lose({ message: 'GPU reset again' });
        await flush();

        expect(app.animationController.isRunning).toBe(false);
        expect(storage.setItem).toHaveBeenCalledExactlyOnceWith('weatherclock_force_webgl_once', '1');
        expect(reload).toHaveBeenCalledOnce();
        expect(app.showToast).toHaveBeenCalledExactlyOnceWith(t('graphicsDeviceReset'), 'warning', 5000);
        // Nothing brings the dead device's loop back before the reload.
        app.animationController.suspend('visibility');
        app.animationController.resume('visibility');
        expect(app.animationController.isRunning).toBe(false);
        // The WebGL-only rebuild never runs here.
        app.canvas.dispatchEvent(new Event('webglcontextrestored'));
        expect(app.calls).toEqual([]);
    });

    it('does nothing when the loss arrives after disposal', async () => {
        const { lost, lose } = pendingLoss();
        const app = webgpuApp(lost);
        app.dispose();

        lose({ message: 'late' });
        await flush();

        expect(app.animationController.isRunning).toBe(true);
        expect(storage.setItem).not.toHaveBeenCalled();
        expect(reload).not.toHaveBeenCalled();
        expect(app.showToast).not.toHaveBeenCalled();
    });

    it('reports a fallback that cannot be requested without rejecting', async () => {
        const error = new Error('storage denied');
        storage.setItem.mockImplementation(() => {
            throw error;
        });
        const app = webgpuApp(Promise.resolve({ message: 'GPU reset' }));

        await flush();

        expect(reload).not.toHaveBeenCalled();
        expect(app.animationController.isRunning).toBe(false);
        expect(app.showToast).toHaveBeenLastCalledWith(t('graphicsRecoveryFailed'), 'error', 8000);
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fallback reinitialization failed'), error);
    });

    it('reports a rejected loss promise, unless disposed', async () => {
        const app = webgpuApp(Promise.reject(new Error('broken promise')));
        await flush();
        expect(app.showToast).toHaveBeenCalledExactlyOnceWith(t('graphicsRecoveryFailed'), 'error', 8000);

        const disposed = webgpuApp(Promise.reject(new Error('broken promise')));
        disposed.dispose();
        await flush();
        expect(disposed.showToast).not.toHaveBeenCalled();
        expect(reload).not.toHaveBeenCalled();
    });

    it('only warns when the backend has no loss promise (?backend=webgl2-nodes)', () => {
        const app = makeApp({ isWebGPU: true, backend: {} });
        expect(app.animationController.isRunning).toBe(true);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('unavailable'));
    });
});
