import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
    diskOverlapFraction,
    estimateDanjonL,
    findEclipses,
    getEclipseOnDay,
    getLocalSolarCircumstances,
    getLunarShadow,
    getSolarObscuration
} from '../sky/eclipses.js';
import { METEOR_SHOWERS, getMeteorActivity, getShowerPeakDate, showerZhrAt } from '../sky/meteorShowers.js';
import { getSkyEvents } from '../sky/skyEvents.js';
import { getSunEclipticLongitudeDeg } from '../sky/zodiac.js';
import { getLunarEclipseLightFactor, getMoonlightModel, getSunlightModel } from '../celestialLighting.js';
import { MeteorSystem } from '../effects/meteor-system.js';
import { alignMoonForSolarEclipse } from '../effects/eclipse-visuals.js';
import { createMoon, updateMoonVisuals } from '../moonPhase.js';
import { buildMoonMaterialWebGPU, createMoonMaterial, getMoonUniforms } from '../webgpu/materials/MoonMaterial.js';
import { MOON_SHADING, shadeMoonReference } from '../webgpu/materials/moon-kernel.js';
import * as webgpuModule from 'three/webgpu';
import * as tslModule from 'three/tsl';

const MINUTE = 60000;
/** @param {number} jde */
const jdeToTdMs = (jde) => (jde - 2440587.5) * 86400000;

describe('eclipse search (Meeus ch. 54)', () => {
    const eclipses = findEclipses(new Date('2024-01-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z'));

    it('finds 2024-04-08 total solar eclipse within 1 min of NASA (18:18:29 TD)', () => {
        const e = eclipses.find((x) => x.type === 'solar' && x.date.toISOString().startsWith('2024-04-08'));
        expect(e?.kind).toBe('total');
        const nasa = Date.UTC(2024, 3, 8, 18, 18, 29);
        expect(Math.abs(jdeToTdMs(/** @type {any} */ (e).jde) - nasa)).toBeLessThan(MINUTE);
        expect(e?.gamma).toBeCloseTo(0.3431, 2);
    });

    it('finds 2026-08-12 total solar eclipse within 1 min of NASA (17:47:06 TD)', () => {
        const e = eclipses.find((x) => x.type === 'solar' && x.date.toISOString().startsWith('2026-08-12'));
        expect(e?.kind).toBe('total');
        const nasa = Date.UTC(2026, 7, 12, 17, 47, 6);
        expect(Math.abs(jdeToTdMs(/** @type {any} */ (e).jde) - nasa)).toBeLessThan(MINUTE);
        expect(e?.gamma).toBeCloseTo(0.8977, 2);
    });

    it('classifies the 2024–2026 sequence', () => {
        const kinds = eclipses.map((e) => `${e.type}:${e.kind}:${e.date.toISOString().slice(0, 10)}`);
        expect(kinds).toContain('solar:annular:2024-10-02');
        expect(kinds).toContain('lunar:total:2025-03-14');
        expect(kinds).toContain('lunar:total:2025-09-07');
        expect(kinds).toContain('lunar:total:2026-03-03');
        expect(kinds).toContain('lunar:partial:2026-08-28');
    });

    it('local circumstances: Dallas sees totality on 2024-04-08 near 18:40 UT', () => {
        const e = eclipses.find((x) => x.type === 'solar' && x.date.toISOString().startsWith('2024-04-08'));
        const local = getLocalSolarCircumstances(/** @type {any} */ (e), 32.7767, -96.797);
        expect(local.visible).toBe(true);
        expect(local.obscuration).toBe(1);
        // Published: C2 18:40:40 UT, C3 18:44:24 UT.
        expect(
            Math.abs(/** @type {Date} */ (local.contacts.c2).getTime() - Date.UTC(2024, 3, 8, 18, 40, 40))
        ).toBeLessThan(1.5 * MINUTE);
        expect(
            Math.abs(/** @type {Date} */ (local.contacts.c3).getTime() - Date.UTC(2024, 3, 8, 18, 44, 24))
        ).toBeLessThan(1.5 * MINUTE);
    });

    it('no obscuration on an ordinary day, and Sydney misses the 2024 eclipse', () => {
        expect(getSolarObscuration(new Date('2024-04-20T18:00:00Z'), 40.7, -74).obscuration).toBe(0);
        const e = eclipses.find((x) => x.type === 'solar' && x.date.toISOString().startsWith('2024-04-08'));
        expect(getLocalSolarCircumstances(/** @type {any} */ (e), -33.87, 151.21).visible).toBe(false);
    });

    it('the Moon sits fully in the umbra at the 2025-03-14 totality', () => {
        const shadow = getLunarShadow(new Date('2025-03-14T06:58:00Z'));
        expect(shadow.umbralFraction).toBe(1);
        expect(getLunarShadow(new Date('2025-03-28T06:58:00Z')).penumbralFraction).toBe(0);
    });

    it('marks eclipse days for the timeline and forecast', () => {
        expect(getEclipseOnDay('2026-08-12')?.type).toBe('solar');
        expect(getEclipseOnDay('2026-08-13')).toBe(null);
    });

    it('disk overlap fraction', () => {
        expect(diskOverlapFraction(1, 1, 0)).toBe(1);
        expect(diskOverlapFraction(1, 1, 2)).toBe(0);
        expect(diskOverlapFraction(1, 0.5, 0)).toBeCloseTo(0.25, 6);
        expect(diskOverlapFraction(1, 1, 1)).toBeCloseTo(0.391, 3);
    });
});

describe('lunar eclipse on the moon disk (both backends)', () => {
    // 2025-03-14 totality, seen from New York. The shadow state feeds the same
    // uniforms on the WebGL ShaderMaterial and the WebGPU node material, and the
    // kernel both are generated from paints the disk centre copper.
    const date = new Date('2025-03-14T06:58:00Z');
    const lunar = getLunarShadow(date);
    const danjonL = estimateDanjonL(0.12);
    const sun = new THREE.Vector3(-30, -80, 40);
    const moonPosition = sun
        .clone()
        .negate()
        .normalize()
        .multiplyScalar(30)
        .add(new THREE.Vector3(0.4, 0.2, 0));

    /** @param {THREE.Material} material */
    function drive(material) {
        const group = createMoon();
        const mesh = /** @type {THREE.Mesh} */ (group.getObjectByName('MoonMesh'));
        mesh.material = material;
        group.position.copy(moonPosition);
        updateMoonVisuals(group, sun, null, { lunar, danjonL });
        return /** @type {Record<string, {value: any}>} */ (getMoonUniforms(mesh.material));
    }

    it('feeds identical shadow uniforms to WebGL and WebGPU', () => {
        const gl = drive(createMoonMaterial());
        const gpu = drive(buildMoonMaterialWebGPU({ webgpu: webgpuModule, tsl: tslModule }));
        for (const name of ['uShadowOffset', 'uUmbraRadius', 'uPenumbraRadius', 'uDanjon']) {
            expect(gpu[name].value).toBe(gl[name].value);
        }
        expect(gpu.uShadowDir.value.toArray()).toEqual(gl.uShadowDir.value.toArray());
        expect(gl.uShadowOffset.value).toBeLessThan(gl.uUmbraRadius.value);
    });

    it('paints the disk centre copper during totality, and not a month later', () => {
        const u = drive(createMoonMaterial());
        const viewDir = sun.clone().negate().normalize().negate(); // camera on the Earth side, facing the moon
        const centre = viewDir.toArray();
        /** @param {Record<string, {value: any}>} uniforms */
        const toPlain = (uniforms) =>
            Object.fromEntries(
                Object.entries(uniforms).map(([name, { value }]) => [name, value?.isVector3 ? value.toArray() : value])
            );
        const shading = { ...MOON_SHADING, craterNoise: 0 };
        const total = shadeMoonReference({
            normal: centre,
            worldPosition: centre,
            cameraPosition: viewDir.clone().multiplyScalar(10).toArray(),
            uniforms: toPlain(u),
            shading
        });
        expect(total.umbra).toBeGreaterThan(0.99);
        expect(total.color[0]).toBeGreaterThan(total.color[1]);
        expect(total.color[1]).toBeGreaterThan(total.color[2]);

        const later = getLunarShadow(new Date('2025-04-13T06:58:00Z'));
        const group = createMoon();
        group.position.copy(moonPosition);
        updateMoonVisuals(group, sun, null, { lunar: later, danjonL });
        const after = getMoonUniforms(/** @type {THREE.Mesh} */ (group.getObjectByName('MoonMesh')).material);
        expect(/** @type {any} */ (after).uShadowOffset.value).toBe(1e3);
    });
});

describe('eclipse lighting', () => {
    it('sunlight falls with obscuration', () => {
        expect(getSunlightModel(new Date('2024-04-08T18:40:00Z'), 1, 0.9).eclipseFactor).toBeCloseTo(0.1, 6);
        const full = getSunlightModel(new Date('2024-04-08T18:40:00Z'), 1, 0);
        const dim = getSunlightModel(new Date('2024-04-08T18:40:00Z'), 1, 0.5);
        expect(dim.intensityFactor).toBeCloseTo(full.intensityFactor * 0.5, 6);
    });

    it('moonlight in the umbra keeps only a few percent; Danjon darkens with aerosol', () => {
        expect(getLunarEclipseLightFactor(1, 1)).toBeCloseTo(0.03, 6);
        const lit = getMoonlightModel({ fraction: 1, phase: 0.5 }, { altitudeRad: 1 });
        const eclipsed = getMoonlightModel(
            { fraction: 1, phase: 0.5 },
            { altitudeRad: 1, umbralFraction: 1, penumbralFraction: 1 }
        );
        expect(eclipsed.intensityFactor / lit.intensityFactor).toBeCloseTo(0.03, 6);
        expect(estimateDanjonL(0.05)).toBeGreaterThan(estimateDanjonL(0.6));
    });

    it('lays the scene moon over the sun at the scaled separation', () => {
        const sun = new THREE.Vector3(0, 10, -17).normalize().multiplyScalar(20);
        const moon = new THREE.Vector3(1, 10, -17).normalize().multiplyScalar(20);
        const moved = alignMoonForSolarEclipse(moon, sun, {
            obscuration: 1,
            magnitude: 1.01,
            separationDeg: 0,
            sunRadiusDeg: 0.267,
            moonRadiusDeg: 0.27,
            sunAltitudeDeg: 60
        });
        expect(moved).toBe(true);
        expect(moon.angleTo(sun)).toBeLessThan(1e-6);
        expect(moon.length()).toBeCloseTo(20, 6);
    });
});

describe('meteor showers', () => {
    const perseids = /** @type {import('../sky/meteorShowers.js').MeteorShower} */ (
        METEOR_SHOWERS.find((s) => s.id === 'PER')
    );

    it('Perseids peak at λ☉ = 140.0° (J2000), i.e. 12–13 August', () => {
        expect(perseids.peakSolarLongitude).toBeCloseTo(140.0, 1);
        const peak = getShowerPeakDate(perseids, 2026);
        expect(peak.getUTCMonth()).toBe(7);
        expect([12, 13]).toContain(peak.getUTCDate());
        const precession = (50.29 / 3600) * 26;
        expect(getSunEclipticLongitudeDeg(peak)).toBeCloseTo(140 + precession, 2);
        expect(showerZhrAt(perseids, 140)).toBe(100);
        expect(showerZhrAt(perseids, 200)).toBe(0);
    });

    it('Quadrantid peak lands in early January', () => {
        const qua = /** @type {any} */ (METEOR_SHOWERS.find((s) => s.id === 'QUA'));
        const peak = getShowerPeakDate(qua, 2027);
        expect(peak.getUTCFullYear()).toBe(2027);
        expect(peak.getUTCMonth()).toBe(0);
        expect([3, 4]).toContain(peak.getUTCDate());
    });

    const night = new Date('2026-08-13T07:00:00Z'); // 03:00 EDT, Perseid radiant high, moon new
    const day = new Date('2026-08-12T17:00:00Z');
    const nyc = { latitude: 40.7128, longitude: -74.006 };

    it('rate is positive on a dark Perseid night', () => {
        const activity = getMeteorActivity({ date: night, ...nyc, cloudCover: 0, lightPollution: 0 });
        const per = activity.showers.find((s) => s.id === 'PER');
        expect(per?.radiantAltitudeDeg).toBeGreaterThan(40);
        expect(per?.rate).toBeGreaterThan(30);
    });

    it('rate is zero in daylight and under overcast', () => {
        expect(getMeteorActivity({ date: day, ...nyc, cloudCover: 0 }).totalRate).toBe(0);
        expect(getMeteorActivity({ date: night, ...nyc, cloudCover: 100 }).totalRate).toBe(0);
    });

    it('light pollution cuts the rate', () => {
        const dark = getMeteorActivity({ date: night, ...nyc, lightPollution: 0 }).totalRate;
        const city = getMeteorActivity({ date: night, ...nyc, lightPollution: 1 }).totalRate;
        expect(city).toBeLessThan(dark * 0.2);
    });

    it('streaks are pooled, seeded, radiate from the radiant, and stop under reduced motion', () => {
        const run = () => {
            const parent = new THREE.Group();
            const system = new MeteorSystem(parent, { radius: 2000, seed: 7 });
            const observer = { date: night, ...nyc, cloudCover: 0, lightPollution: 0, reducedMotion: false };
            /** @type {number[]} */
            const counts = [];
            for (let i = 0; i < 6000; i++) {
                system.update(observer, { bright: 1 });
                counts.push(system.getActiveCount());
            }
            return { system, counts };
        };
        const a = run();
        const b = run();
        expect(a.system.spawned).toBeGreaterThan(0);
        expect(a.counts).toEqual(b.counts);
        expect(a.system.positions.length).toBe(32 * 6);

        // Every live streak's head is farther from its radiant than its tail.
        for (const slot of a.system.slots) {
            if (!slot.active) continue;
            expect(slot.direction.dot(slot.radiant)).toBeCloseTo(0, 6);
        }

        a.system.update({ date: night, ...nyc, cloudCover: 0, lightPollution: 0, reducedMotion: true }, { bright: 1 });
        a.system.reducedMotion = true;
        a.system.update({ date: night, ...nyc, cloudCover: 0, lightPollution: 0, reducedMotion: true }, { bright: 1 });
        expect(a.system.lines.visible).toBe(false);
        expect(a.system.getActiveCount()).toBe(0);
    });

    it('nothing spawns in daylight', () => {
        const system = new MeteorSystem(new THREE.Group(), { radius: 2000, seed: 3 });
        const observer = { date: day, ...nyc, cloudCover: 0, lightPollution: 0, reducedMotion: false };
        for (let i = 0; i < 3000; i++) system.update(observer, { bright: 1 });
        expect(system.spawned).toBe(0);
    });
});

describe('getSkyEvents', () => {
    it('reports the next eclipses and active showers', () => {
        const report = getSkyEvents({ date: new Date('2026-08-10T00:00:00Z'), latitude: 40.42, longitude: -3.7 });
        expect(report.eclipses[0].date.startsWith('2026-08-12')).toBe(true);
        expect(report.eclipses[0].local.visible).toBe(true);
        expect(report.meteors.active.some((s) => s.id === 'PER')).toBe(true);
    });
});
