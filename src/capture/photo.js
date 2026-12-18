// Photo mode: render one high-resolution frame and export it as a share-card PNG.
import { CAPTURE_CONFIG, computeExportPixelRatio } from './capture-config.js';
import { buildCaptionLines, compositeCaption } from './caption.js';
import { shareOrDownload } from './share.js';
import { t } from '../i18n/strings.js';

/**
 * Read caption inputs from the live UI, with localStorage as location fallback.
 * @param {AppState} state
 */
function readCaptionContext(state) {
    const elementText = (/** @type {string} */ id) => document.getElementById(id)?.textContent?.trim() || '';
    let locationName = elementText('location');
    // Ignore transient status strings shown in the location slot.
    if (/detecting|loading|retrying|updating|unavailable/i.test(locationName)) locationName = '';
    if (!locationName) locationName = localStorage.getItem('weatherclock_location') || '';
    return {
        simulationTime: state.simulationTime,
        locationName,
        tempText: elementText('current-temp'),
        // Before data arrives (or when none will) the description line is a status message, not a condition.
        descriptionText: ['loading', 'error'].includes(document.body.dataset.weatherState ?? '')
            ? ''
            : elementText('current-description')
    };
}

/** @param {Date} date */
function formatTimestamp(date) {
    const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/**
 * Capture the current scene at export resolution and save/share it as a PNG
 * with a caption strip. Works on both WebGL and WebGPU pipelines because the
 * blob is read in the same task as an explicit render — no
 * `preserveDrawingBuffer` needed (the drawing buffer is invalidated only once
 * the frame is composited; the async toBlob callback still gets the snapshot).
 * @param {Object} deps
 * @param {any} deps.renderer active Three.js renderer (WebGL or WebGPU)
 * @param {any} deps.pipeline post-processing pipeline ({render, setSize, setPixelRatio})
 * @param {any} deps.state shared application state (uses simulationTime)
 * @param {(message: string, type?: string, durationMs?: number) => void} [deps.showToast]
 * @param {(date: Date) => Promise<void>} [deps.syncEphemeris] exact sky ephemeris before the frame renders
 * @param {() => string} [deps.getShareUrl] link to this moment, offered alongside the photo
 */
export async function capturePhoto({
    renderer,
    pipeline,
    state,
    showToast = () => {},
    syncEphemeris = async () => {},
    getShareUrl
}) {
    document.body.classList.add('capture-mode');
    try {
        const pngBlob = await renderPhotoBlob({ renderer, pipeline, state, syncEphemeris });
        const filename = `${CAPTURE_CONFIG.filenamePrefix}-${formatTimestamp(state.simulationTime)}.png`;
        const result = await shareOrDownload(pngBlob, filename, { url: getShareUrl?.() });
        if (result === 'downloaded') showToast(t('photoSaved'), 'success', 2500);
        else if (result === 'shared') showToast(t('photoShared'), 'success', 2500);
    } catch (error) {
        console.error('Photo capture failed:', error);
        showToast(t('photoCaptureFailed'), 'error');
    } finally {
        document.body.classList.remove('capture-mode');
    }
}

/**
 * Render the share card (scene at export resolution + caption strip) and
 * return it as a PNG blob, restoring the live resolution afterwards. The
 * pure half of {@link capturePhoto}; the e2e "shared link reproduces the
 * frame" check hashes its output.
 * @param {{renderer: any, pipeline: any, state: any, syncEphemeris?: (date: Date) => Promise<void>}} deps
 * @returns {Promise<Blob>}
 */
export async function renderPhotoBlob({ renderer, pipeline, state, syncEphemeris = async () => {} }) {
    const canvas = renderer.domElement;
    const previousRatio = renderer.getPixelRatio();
    const exportRatio = computeExportPixelRatio(previousRatio);

    try {
        await syncEphemeris(state.simulationTime);
        renderer.setPixelRatio(exportRatio);
        renderer.setSize(window.innerWidth, window.innerHeight);
        pipeline.setPixelRatio?.(exportRatio);
        pipeline.setSize(window.innerWidth, window.innerHeight);
        pipeline.render();

        const sceneBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        if (!sceneBlob) throw new Error('canvas.toBlob returned null');

        // The GL buffer may be cleared by now, so composite from the blob,
        // not from the live canvas.
        const bitmap = await createImageBitmap(sceneBlob);
        const lines = buildCaptionLines(readCaptionContext(state));
        const composed = compositeCaption(bitmap, lines, exportRatio);
        bitmap.close?.();

        /** @type {Blob|null} */
        const pngBlob = await new Promise((resolve) => composed.toBlob(resolve, 'image/png'));
        if (!pngBlob) throw new Error('composited canvas.toBlob returned null');
        return pngBlob;
    } finally {
        renderer.setPixelRatio(previousRatio);
        renderer.setSize(window.innerWidth, window.innerHeight);
        pipeline.setPixelRatio?.(previousRatio);
        pipeline.setSize(window.innerWidth, window.innerHeight);
        pipeline.render(); // repaint immediately so the resize clear is never visible
    }
}
