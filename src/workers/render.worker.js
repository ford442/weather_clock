/**
 * The render worker (`?offscreen=1`, #193 prototype). Owns a renderer on the
 * `OffscreenCanvas` the page transferred, runs `offscreen/render-scene.js`, and
 * paces itself with the worker's own `requestAnimationFrame`, so a busy main
 * thread cannot delay a frame.
 *
 * Speaks the shared `workers/rpc.js` protocol:
 *   init {canvas, width, height, pixelRatio, backend, quality} (canvas transferred)
 *   state {…RenderSceneState patch}
 *   resize {width, height, pixelRatio}
 *   frameTiming / resetFrameTiming / rendererInfo / simulationTime
 * and posts a `ready` event once the first frame has rendered.
 */
import { createRenderScene } from '../offscreen/render-scene.js';
import { postEvent, serveRequests } from './rpc.js';

const scope = /** @type {any} */ (self);

/** @type {import('../offscreen/render-scene.js').RenderScene|null} */
let renderScene = null;

/** @param {number} now */
function loop(now) {
    if (!renderScene) return;
    renderScene.frame(now);
    scope.requestAnimationFrame(loop);
}

function requireScene() {
    if (!renderScene) throw new Error('render worker not initialised');
    return renderScene;
}

serveRequests(scope, async (kind, payload) => {
    switch (kind) {
        case 'init': {
            if (typeof scope.requestAnimationFrame !== 'function') {
                throw new Error('requestAnimationFrame is not available in this worker');
            }
            renderScene = await createRenderScene(payload);
            scope.requestAnimationFrame((/** @type {number} */ now) => {
                loop(now);
                postEvent(scope, 'ready', requireScene().getRendererInfo());
            });
            return { result: requireScene().getRendererInfo() };
        }
        case 'state':
            requireScene().setState(payload);
            return { result: true };
        case 'resize':
            requireScene().resize(payload.width, payload.height, payload.pixelRatio);
            return { result: true };
        case 'frameTiming':
            return { result: requireScene().getFrameTiming() };
        case 'resetFrameTiming':
            requireScene().resetFrameTiming();
            return { result: true };
        case 'rendererInfo':
            return { result: requireScene().getRendererInfo() };
        case 'simulationTime':
            return { result: requireScene().getSimulationTime().getTime() };
        default:
            throw new Error(`Unknown render request: ${kind}`);
    }
});
