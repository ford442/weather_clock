/**
 * Quality from measured GPU time instead of a frame-rate guess.
 *
 * The rendering tiers (`QUALITY_CONFIG`) and the sky tiers
 * (`SKY_QUALITY_TIERS`) form one ladder, cheapest last. The sky steps first
 * because dropping the faint field and the translucent Milky Way costs the
 * least visually; the renderer tier (pixel ratio, bloom, shadows, particles)
 * follows. A rolling median of GPU ms per frame walks the ladder with
 * hysteresis: down quickly when frames are over budget, up only after a long
 * stretch well under it, and never above the tier the user chose.
 */

/** @typedef {{render: QualityTier, sky: 'high'|'medium'|'low'}} QualityRung */

/** @type {ReadonlyArray<QualityRung>} */
export const QUALITY_LADDER = Object.freeze([
    { render: 'high', sky: 'high' },
    { render: 'high', sky: 'medium' },
    { render: 'medium', sky: 'medium' },
    { render: 'medium', sky: 'low' },
    { render: 'low', sky: 'low' }
]);

export const GPU_QUALITY_CONFIG = Object.freeze({
    /** GPU budget per frame at 60 Hz. */
    frameBudgetMs: 1000 / 60,
    /** Step down when the median is over this share of the budget… */
    downAtBudget: 0.85,
    /** …and up only when it is under this share. The gap is the hysteresis. */
    upAtBudget: 0.45,
    /** Measured frames needed before any decision. */
    minSamples: 60,
    /** Over budget must hold this long (wall ms) before stepping down. */
    downHoldMs: 3000,
    /** Under budget must hold this long before stepping back up. */
    upHoldMs: 20000,
    /** Nothing moves for this long after a step, so the new rung settles. */
    cooldownMs: 8000
});

/**
 * The highest (most expensive) rung for a rendering tier.
 * @param {QualityTier} tier
 * @returns {number}
 */
export function rungForTier(tier) {
    const index = QUALITY_LADDER.findIndex((rung) => rung.render === tier);
    return index < 0 ? 0 : index;
}

/**
 * Pure hysteresis state machine. Feed it the rolling median each frame;
 * it answers with the rung to move to, or `null` to stay.
 */
export class GpuQualityGovernor {
    /** @param {QualityTier} ceilingTier - the tier the user chose (never exceeded) */
    constructor(ceilingTier) {
        this.ceiling = rungForTier(ceilingTier);
        this.rung = this.ceiling;
        this._overSince = Number.NaN;
        this._underSince = Number.NaN;
        this._cooldownUntil = 0;
        /** @type {{at: number, from: number, to: number, medianMs: number}|null} */
        this.lastStep = null;
    }

    /**
     * The user picked a tier: that becomes both the ceiling and the rung.
     * @param {QualityTier} tier
     * @param {number} nowMs
     */
    setUserTier(tier, nowMs) {
        this.ceiling = rungForTier(tier);
        this.rung = this.ceiling;
        this._overSince = Number.NaN;
        this._underSince = Number.NaN;
        this._cooldownUntil = nowMs + GPU_QUALITY_CONFIG.cooldownMs;
    }

    /**
     * @param {number|null} medianMs
     * @param {number} samples
     * @param {number} nowMs
     * @returns {number|null} the new rung, or null to stay
     */
    observe(medianMs, samples, nowMs) {
        const config = GPU_QUALITY_CONFIG;
        if (medianMs == null || samples < config.minSamples || nowMs < this._cooldownUntil) return null;
        const over = medianMs > config.frameBudgetMs * config.downAtBudget;
        const under = medianMs < config.frameBudgetMs * config.upAtBudget;

        this._overSince = over ? (Number.isFinite(this._overSince) ? this._overSince : nowMs) : Number.NaN;
        this._underSince = under ? (Number.isFinite(this._underSince) ? this._underSince : nowMs) : Number.NaN;

        let next = this.rung;
        if (over && nowMs - this._overSince >= config.downHoldMs && this.rung < QUALITY_LADDER.length - 1) {
            next = this.rung + 1;
        } else if (under && nowMs - this._underSince >= config.upHoldMs && this.rung > this.ceiling) {
            next = this.rung - 1;
        }
        if (next === this.rung) return null;

        this.lastStep = { at: nowMs, from: this.rung, to: next, medianMs };
        this.rung = next;
        this._overSince = Number.NaN;
        this._underSince = Number.NaN;
        this._cooldownUntil = nowMs + config.cooldownMs;
        return next;
    }

    /** @returns {QualityRung} */
    current() {
        return QUALITY_LADDER[this.rung];
    }
}
