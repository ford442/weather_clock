import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { createJSOps, pcgHash } from '../webgpu/kernel-ops.js';
import {
    PRECIPITATION_CONFIG,
    activeParticleCount,
    rainStepKernel,
    sundialSurfaceKernel,
    windVelocity
} from '../effects/precipitation/kernels.js';
import {
    createCpuParticles,
    createCpuSplashes,
    initParticlesCPU,
    stepRainCPU,
    stepSnowCPU,
    stepSplashCPU
} from '../effects/precipitation/cpu-executor.js';
import { SUNDIAL_COLLIDER, precipitationBounds, precipitationSeed } from '../effects/precipitation/layout.js';
import { RainSystem } from '../effects/rain-system.js';
import { SnowSystem } from '../effects/snow-system.js';
import { SplashSystem } from '../effects/splash-system.js';
import { SCENE_LAYOUT } from '../scene-layout.js';
import { ResourceManager } from '../effects/cloud-resources.js';
import { SUNDIAL_DIMENSIONS } from '../sundial.js';

const k = createJSOps();
const current = precipitationBounds(SCENE_LAYOUT.zones.current);

describe('precipitation kernels', () => {
    it('takes its geometry from SCENE_LAYOUT and SUNDIAL_DIMENSIONS', () => {
        const { volume } = SCENE_LAYOUT;
        expect(current).toMatchObject({
            minX: SCENE_LAYOUT.zones.current.minX,
            maxX: SCENE_LAYOUT.zones.current.maxX,
            minY: volume.minY,
            maxY: volume.maxY,
            resetY: volume.resetY,
            minZ: volume.minZ,
            maxZ: volume.maxZ
        });
        expect(SUNDIAL_COLLIDER.faceRadius).toBe(SUNDIAL_DIMENSIONS.face.radius);
        expect(SUNDIAL_COLLIDER.baseRadiusBottom).toBe(SUNDIAL_DIMENSIONS.base.radiusBottom);
    });

    it('finds the dial face, base ring, sloped side, and floor', () => {
        const d = SUNDIAL_COLLIDER;
        expect(sundialSurfaceKernel(k, 0, 0, d, -5)).toBeCloseTo(d.faceTop, 9);
        expect(sundialSurfaceKernel(k, 2.9, 0, d, -5)).toBeCloseTo(d.baseTop, 9);
        const mid = (d.baseRadiusTop + d.baseRadiusBottom) / 2;
        expect(sundialSurfaceKernel(k, 0, mid, d, -5)).toBeCloseTo((d.baseTop + d.baseBottom) / 2, 9);
        expect(sundialSurfaceKernel(k, 3.5, 0, d, -5)).toBe(-5);
    });

    it('splashes a drop that crosses the face and respawns it in the top band', () => {
        const d = SUNDIAL_COLLIDER;
        const state = { px: 0.5, py: d.faceTop + 0.05, pz: 0.5, vx: 0, vy: -15, vz: 0 };
        const out = /** @type {Record<string, any>} */ (
            rainStepKernel(
                k,
                { state, ids: { index: 3, seed: 9, frame: 4 }, dt: 0.016, windX: 0, windZ: 0 },
                current,
                d
            )
        );
        expect(out.hit).toBe(true);
        expect(out.splash).toBe(true);
        expect(out.surfaceY).toBeCloseTo(d.faceTop, 9);
        expect(out.hitX).toBeCloseTo(0.5, 9);
        expect(out.py).toBeGreaterThanOrEqual(current.resetY);
        expect(out.py).toBeLessThanOrEqual(current.maxY);
        expect(out.vy).toBeLessThanOrEqual(-PRECIPITATION_CONFIG.rain.fallSpeedMin);
    });

    it('lets a drop already below the face fall to the floor without splashing', () => {
        const d = SUNDIAL_COLLIDER;
        const state = { px: 0.5, py: d.faceTop - 1, pz: 0.5, vx: 0, vy: -15, vz: 0 };
        const out = /** @type {Record<string, any>} */ (
            rainStepKernel(
                k,
                { state, ids: { index: 0, seed: 1, frame: 1 }, dt: 0.016, windX: 0, windZ: 0 },
                current,
                d
            )
        );
        expect(out.splash).toBe(false);
        expect(out.hit).toBe(false);
    });

    it('scales active particles with intensity on both backends', () => {
        expect(activeParticleCount(0, 2000)).toBe(0);
        expect(activeParticleCount(0.05, 2000)).toBe(PRECIPITATION_CONFIG.minActive);
        expect(activeParticleCount(1, 2000)).toBe(1000);
        expect(activeParticleCount(5, 2000)).toBe(2000);
        expect(activeParticleCount(1, 20)).toBe(20);
    });

    it('maps the wind the way the dust and clouds do', () => {
        // Same (90 - dir) mapping as wind-dust-system and cloud-system, so rain,
        // snow, dust and clouds always drift together. From the south blows +Z.
        const south = windVelocity(10, 180, 1);
        expect(south.z).toBeCloseTo(10, 9);
        expect(south.x).toBeCloseTo(0, 9);
        const rad = ((90 - 270) * Math.PI) / 180;
        expect(windVelocity(10, 270, 1).x).toBeCloseTo(Math.cos(rad) * 10, 9);
    });

    it('draws its randomness from the same PCG hash as TSL', () => {
        expect(k.hash(12345)).toBe(pcgHash(12345));
        expect(k.uadd(0xffffffff, 2)).toBe(1);
    });
});

describe('CPU executor', () => {
    it('replays exactly from a seed', () => {
        const a = createCpuParticles(64, 42);
        const b = createCpuParticles(64, 42);
        initParticlesCPU(a, 'rain', current);
        initParticlesCPU(b, 'rain', current);
        for (let i = 0; i < 50; i++) {
            stepRainCPU(a, 64, { dt: 1 / 60, windX: 1, windZ: -2 }, current, SUNDIAL_COLLIDER);
            stepRainCPU(b, 64, { dt: 1 / 60, windX: 1, windZ: -2 }, current, SUNDIAL_COLLIDER);
        }
        expect(Array.from(a.positions)).toEqual(Array.from(b.positions));
        const c = createCpuParticles(64, 43);
        initParticlesCPU(c, 'rain', current);
        expect(Array.from(c.positions)).not.toEqual(Array.from(a.positions));
    });

    it('splashes only on the dial, at its surface', () => {
        const store = createCpuParticles(2000, 5);
        initParticlesCPU(store, 'rain', current);
        /** @type {number[][]} */
        const hits = [];
        for (let i = 0; i < 240; i++) {
            stepRainCPU(store, 2000, { dt: 1 / 60, windX: 0, windZ: 0 }, current, SUNDIAL_COLLIDER, (_i, x, y, z) =>
                hits.push([x, y, z])
            );
        }
        expect(hits.length).toBeGreaterThan(50);
        for (const [x, y, z] of hits) {
            const r = Math.hypot(x, z);
            expect(r).toBeLessThan(SUNDIAL_COLLIDER.baseRadiusBottom);
            expect(y).toBeCloseTo(sundialSurfaceKernel(k, x, z, SUNDIAL_COLLIDER, current.minY), 6);
        }
    });

    it('moves snow on its own clock', () => {
        const a = createCpuParticles(32, 8);
        const b = createCpuParticles(32, 8);
        initParticlesCPU(a, 'snow', current);
        initParticlesCPU(b, 'snow', current);
        stepSnowCPU(a, 32, { dt: 0.02, windX: 0, windZ: 0, time: 3 }, current);
        stepSnowCPU(b, 32, { dt: 0.02, windX: 0, windZ: 0, time: 3 }, current);
        expect(Array.from(a.positions)).toEqual(Array.from(b.positions));
    });

    it('drains a splash in a third of a second and parks it', () => {
        const { positions, life } = createCpuSplashes(2, PRECIPITATION_CONFIG.splash.parkedY);
        life[0] = 1;
        positions[1] = 0.27;
        for (let i = 0; i < 6; i++) stepSplashCPU(positions, life, 0.05);
        expect(life[0]).toBeGreaterThan(0);
        stepSplashCPU(positions, life, 0.05);
        expect(life[0]).toBe(0);
        expect(positions[1]).toBe(PRECIPITATION_CONFIG.splash.parkedY);
    });
});

describe('precipitation systems (one class per feature)', () => {
    it('seeds each zone differently and deterministically', () => {
        const { past, current: now, future } = SCENE_LAYOUT.zones;
        const seeds = [past, now, future].map((z) => precipitationSeed(z, 'rain'));
        expect(new Set(seeds).size).toBe(3);
        expect(precipitationSeed(now, 'rain')).not.toBe(precipitationSeed(now, 'snow'));
        expect(precipitationSeed(now, 'rain')).toBe(seeds[1]);
    });

    it('feeds dial hits from the current-zone rain into the splash pool', () => {
        const scene = new THREE.Scene();
        const splash = new SplashSystem(scene, null, 500);
        const rain = new RainSystem(scene, SCENE_LAYOUT.zones.current, 2000);
        rain.setSplashSystem(splash);
        try {
            let alive = 0;
            for (let frame = 0; frame < 300; frame++) {
                rain.update(1 / 60, 0, 0, 4, null, null, null, null);
                alive = Math.max(
                    alive,
                    Array.from(/** @type {Float32Array} */ (splash.cpu?.life)).filter((l) => l > 0).length
                );
                splash.update(null, 1 / 60);
            }
            expect(alive).toBeGreaterThan(0);
            const y = /** @type {Float32Array} */ (splash.cpu?.positions);
            const lifted = SUNDIAL_COLLIDER.faceTop + PRECIPITATION_CONFIG.rain.splashLift;
            const life = /** @type {Float32Array} */ (splash.cpu?.life);
            for (let i = 0; i < life.length; i++) {
                if (life[i] > 0) expect(y[i * 3 + 1]).toBeLessThanOrEqual(lifted + 1e-6);
            }
        } finally {
            rain.dispose();
            splash.dispose();
        }
    });

    it('draws rain as streaks trailing the drop by velocity × streakSeconds', () => {
        const rain = new RainSystem(new THREE.Scene(), undefined, 4);
        try {
            const p = /** @type {Float32Array} */ (rain.cpu?.positions);
            const v = /** @type {Float32Array} */ (rain.cpu?.velocities);
            const lines = rain.mesh.geometry.attributes.position.array;
            expect(lines[3]).toBe(p[0]);
            expect(lines[4]).toBe(p[1]);
            expect(lines[1]).toBeCloseTo(p[1] - v[1] * PRECIPITATION_CONFIG.rain.streakSeconds, 5);
        } finally {
            rain.dispose();
        }
    });

    it('hides when the intensity goes to zero', () => {
        // The flake sprite is a canvas texture; Node has no canvas.
        vi.spyOn(ResourceManager, 'getCloudTexture').mockReturnValue(new THREE.Texture());
        const snow = new SnowSystem(new THREE.Scene(), undefined, 100);
        try {
            for (let i = 0; i < 30; i++) snow.update(0.1, 0, 0, 2, null);
            expect(snow.mesh.visible).toBe(true);
            for (let i = 0; i < 200; i++) snow.update(0.1, 0, 0, 0, null);
            expect(snow.mesh.visible).toBe(false);
            expect(snow.activeCount).toBe(0);
        } finally {
            snow.dispose();
            vi.restoreAllMocks();
        }
    });
});
