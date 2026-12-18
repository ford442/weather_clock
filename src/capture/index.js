// Capture module entry: photo mode + time-lapse export wiring.
import { capturePhoto, renderPhotoBlob } from './photo.js';
import { shareLink } from './share.js';
import { t } from '../i18n/strings.js';

/**
 * Wire the photo-capture and time-lapse buttons and return handles used by
 * the keyboard shortcuts and the reduced-motion preference handler.
 * @param {Object} deps
 * @param {AppState} deps.state
 * @param {any} deps.renderer active Three.js renderer (WebGL or WebGPU)
 * @param {any} deps.pipeline post-processing pipeline
 * @param {any} deps.animationController
 * @param {any} deps.modeController
 * @param {(message: string, type?: string, durationMs?: number) => void} deps.showToast
 * @param {() => string} [deps.getShareUrl]
 */
export function setupCapture({
    state,
    renderer,
    pipeline,
    animationController,
    modeController,
    showToast,
    getShareUrl
}) {
    // The recorder (MediaRecorder plumbing) loads on first use, off the boot chunk.
    /** @type {import('./timelapse.js').TimelapseRecorder|null} */
    let recorder = null;
    const getRecorder = async () => {
        if (!recorder) {
            const { TimelapseRecorder } = await import('./timelapse.js');
            recorder ??= new TimelapseRecorder({
                state,
                animationController,
                modeController,
                canvas: renderer.domElement,
                showToast
            });
        }
        return recorder;
    };

    const takePhoto = () =>
        capturePhoto({
            renderer,
            pipeline,
            state,
            showToast,
            syncEphemeris: (date) => animationController.syncEphemeris(date),
            getShareUrl
        });
    /** "Share this moment": a link that reopens this exact scene. */
    const shareMoment = async () => {
        if (!getShareUrl) return;
        const result = await shareLink(getShareUrl());
        if (result === 'copied') showToast(t('momentLinkCopied'), 'success', 2500);
        else if (result === 'shared') showToast(t('momentLinkShared'), 'success', 2500);
        else if (result === 'failed') showToast(t('momentLinkFailed'), 'error');
    };
    /** The photo card's PNG, without sharing it (tests and aetherDebug). */
    const renderPhoto = () =>
        renderPhotoBlob({
            renderer,
            pipeline,
            state,
            syncEphemeris: (date) => animationController.syncEphemeris(date)
        });
    const toggleTimelapse = async () => {
        const active = await getRecorder();
        if (active.isRecording) active.cancel();
        else active.start();
    };

    document.getElementById('photo-capture')?.addEventListener('click', takePhoto);
    document.getElementById('share-moment')?.addEventListener('click', shareMoment);
    document.getElementById('timelapse-record')?.addEventListener('click', toggleTimelapse);
    document.getElementById('timelapse-cancel')?.addEventListener('click', () => recorder?.cancel());

    const setReducedMotion = (/** @type {boolean} */ reduced) => {
        const button = document.getElementById('timelapse-record');
        if (button) button.hidden = reduced;
    };
    setReducedMotion(state.reducedMotion);

    return {
        capturePhoto: takePhoto,
        shareMoment,
        renderPhoto,
        toggleTimelapse,
        get recorder() {
            return recorder;
        },
        setReducedMotion
    };
}
