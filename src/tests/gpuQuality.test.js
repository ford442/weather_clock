import { describe, expect, it } from 'vitest';
import { GPU_QUALITY_CONFIG, GpuQualityGovernor, QUALITY_LADDER, rungForTier } from '../app/gpu-quality.js';
import { GPU_FRAME_TIMER_CONFIG, GpuFrameTimer, quantile } from '../webgpu/GpuFrameTimer.js';
import { resolveContextPolicy } from '../webgpu/RendererFactory.js';

const budget = GPU_QUALITY_CONFIG.frameBudgetMs;
const slow = budget * 1.2;
const fast = budget * 0.2;
const ok = budget * 0.65; // between the two thresholds: the dead band

/** Feed a constant median every 500 ms for `ms`, returning every step taken. */
function drive(governor, medianMs, ms, start = 0) {
    const steps = [];
    for (let t = start; t <= start + ms; t += 500) {
        const next = governor.observe(medianMs, 90, t);
        if (next != null) steps.push({ t, next });
    }
    return steps;
}

describe('GpuQualityGovernor', () => {
    it('needs a full window before it decides anything', () => {
        const governor = new GpuQualityGovernor('high');
        expect(governor.observe(slow, GPU_QUALITY_CONFIG.minSamples - 1, 1e6)).toBeNull();
        expect(governor.observe(null, 90, 1e6)).toBeNull();
    });

    it('steps down one rung at a time, sky first, after the hold and between cooldowns', () => {
        const governor = new GpuQualityGovernor('high');
        const steps = drive(governor, slow, 60000);
        expect(steps.map((step) => step.next)).toEqual([1, 2, 3, 4]);
        expect(QUALITY_LADDER[1]).toEqual({ render: 'high', sky: 'medium' });
        expect(steps[0].t).toBeGreaterThanOrEqual(GPU_QUALITY_CONFIG.downHoldMs);
        for (let i = 1; i < steps.length; i++) {
            expect(steps[i].t - steps[i - 1].t).toBeGreaterThanOrEqual(
                GPU_QUALITY_CONFIG.cooldownMs + GPU_QUALITY_CONFIG.downHoldMs
            );
        }
    });

    it('holds still inside the dead band (hysteresis)', () => {
        const governor = new GpuQualityGovernor('high');
        drive(governor, slow, 12000);
        const rung = governor.rung;
        expect(drive(governor, ok, 120000, 20000)).toEqual([]);
        expect(governor.rung).toBe(rung);
    });

    it('climbs back only after a long fast stretch, and never above the user tier', () => {
        const governor = new GpuQualityGovernor('medium');
        expect(governor.rung).toBe(rungForTier('medium'));
        drive(governor, slow, 30000);
        expect(governor.rung).toBe(QUALITY_LADDER.length - 1);
        const up = drive(governor, fast, 300000, 40000);
        expect(up[0].t - 40000).toBeGreaterThanOrEqual(GPU_QUALITY_CONFIG.upHoldMs);
        expect(governor.rung).toBe(rungForTier('medium'));
        expect(governor.current().render).toBe('medium');
    });

    it('takes a manual tier as both rung and ceiling', () => {
        const governor = new GpuQualityGovernor('low');
        governor.setUserTier('high', 0);
        expect(governor.rung).toBe(0);
        expect(governor.observe(fast, 90, 1e6)).toBeNull();
    });
});

describe('GpuFrameTimer', () => {
    it('reports unsupported without a timer extension or timestamp feature', () => {
        expect(new GpuFrameTimer({ getContext: () => null }, false).supported).toBe(false);
        expect(new GpuFrameTimer({ backend: { trackTimestamp: false } }, true).supported).toBe(false);
    });

    it('uses WebGPU timestamp queries when three tracks them', async () => {
        const renderer = { backend: { trackTimestamp: true }, resolveTimestampsAsync: async () => 4.5 };
        const timer = new GpuFrameTimer(renderer, true);
        expect(timer.getStats().source).toBe('timestamp-query');
        timer.begin();
        timer.end();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(timer.getStats()).toMatchObject({ supported: true, lastMs: 4.5, medianMs: 4.5, samples: 1 });
    });

    it('keeps a rolling window and a median that ignores spikes', () => {
        const timer = new GpuFrameTimer({ getContext: () => null }, false);
        for (let i = 0; i < GPU_FRAME_TIMER_CONFIG.windowSize + 10; i++) timer.record(i % 10 === 0 ? 100 : 5);
        expect(timer.samples).toHaveLength(GPU_FRAME_TIMER_CONFIG.windowSize);
        expect(timer.getStats().medianMs).toBe(5);
        expect(quantile([1, 2, 3, 4])).toBe(2.5);
        expect(quantile([])).toBeNull();
    });
});

describe('resolveContextPolicy', () => {
    it('asks for low power only on battery, and kiosks always get the fast GPU', () => {
        expect(resolveContextPolicy({ discharging: true }).powerPreference).toBe('low-power');
        expect(resolveContextPolicy({ discharging: false }).powerPreference).toBe('high-performance');
        expect(resolveContextPolicy({ discharging: null }).powerPreference).toBe('high-performance');
        expect(resolveContextPolicy({ discharging: true, kiosk: true })).toMatchObject({
            powerPreference: 'high-performance',
            reason: 'kiosk'
        });
    });

    it('drops MSAA where the post chain runs FXAA (high-DPR screens)', () => {
        expect(resolveContextPolicy({ devicePixelRatio: 1 })).toMatchObject({ antialias: true, postAA: false });
        expect(resolveContextPolicy({ devicePixelRatio: 3 })).toMatchObject({ antialias: false, postAA: true });
    });

    it('keys on the pixel ratio the tier actually draws at', () => {
        // A DPR-3 phone on the low tier (capped at 1×) keeps MSAA.
        expect(resolveContextPolicy({ devicePixelRatio: 3, pixelRatioCap: 1 })).toMatchObject({ antialias: true });
        expect(resolveContextPolicy({ devicePixelRatio: 3, pixelRatioCap: 1.5 })).toMatchObject({ antialias: true });
        expect(resolveContextPolicy({ devicePixelRatio: 3, pixelRatioCap: 2 })).toMatchObject({ postAA: true });
    });

    it('lets ?aa= pin MSAA or FXAA at any DPR (for measurement)', () => {
        expect(resolveContextPolicy({ devicePixelRatio: 3, aa: 'msaa' })).toMatchObject({
            antialias: true,
            postAA: false,
            aaOverride: 'msaa'
        });
        expect(resolveContextPolicy({ devicePixelRatio: 1, aa: 'fxaa' })).toMatchObject({
            antialias: false,
            postAA: true
        });
    });
});
