import { getQualityTier, setQualityTier, applyQualityTier } from '../rendering.js';
import { updateQualityButton, showToast } from '../ui.js';
import { t } from '../i18n/strings.js';

/**
 * Live quality-tier switching: stop the loop, re-budget the scene, restart.
 * Falls back to a reload if the live switch throws.
 * @param {{animationController: import('../animation.js').AnimationController, scene3d: any, clock: any, stats: any}} deps
 * @returns {(tier: QualityTier, options?: {automatic?: boolean, fps?: number, gpuMs?: number}) => Promise<void>}
 */
export function createQualityChanger({ animationController, scene3d, clock, stats }) {
    let qualityChangeInProgress = false;
    return async function changeQuality(tier, { automatic = false, fps = 0, gpuMs = 0 } = {}) {
        const current = getQualityTier();
        if (!automatic) animationController.onUserQualityTier?.(tier);
        if (current === tier || qualityChangeInProgress) return;

        qualityChangeInProgress = true;
        animationController.stop();
        try {
            await applyQualityTier(tier, scene3d);
            setQualityTier(tier);
            updateQualityButton(tier);
            const reason = !automatic ? '' : gpuMs ? ` (GPU ${gpuMs} ms/frame)` : ` after averaging ${fps} FPS`;
            showToast(t('qualityChanged', tier.toUpperCase(), reason), automatic ? 'warning' : 'success');
            animationController.start(clock, stats);
        } catch (error) {
            console.error('Live quality change failed; reloading as a fallback:', error);
            setQualityTier(tier);
            showToast(t('qualityChangeFailed', tier.toUpperCase()), 'warning');
            setTimeout(() => window.location.reload(), 1500);
        } finally {
            qualityChangeInProgress = false;
        }
    };
}
