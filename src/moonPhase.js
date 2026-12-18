import * as THREE from 'three';
import { getLunarShadowFrame } from './effects/eclipse-visuals.js';
import { createMoonMaterial, createMoonMaterialWebGPU, getMoonUniforms } from './webgpu/materials/MoonMaterial.js';

/** Tuning for the moon disk's own appearance (the light it casts lives in weatherLighting.js). */
export const MOON_DISK_CONFIG = {
    /** Surface brightness at a quarter moon vs. at full — the opposition surge on the disk itself. */
    minSurfaceBrightness: 0.85,
    maxSurfaceBrightness: 1.15,
    /** How dark extinction is allowed to take the disk at the horizon. */
    minHorizonBrightness: 0.35,
    /** Clamp on the super/micromoon apparent-size swing, ±5% of mean. */
    maxApparentSizeDelta: 0.06
};

/** @param {Date} [date] */
export function calculateMoonPhase(date = new Date()) {
    // Moon phase calculation using astronomical algorithm
    let year = date.getFullYear();
    let month = date.getMonth() + 1;
    const day = date.getDate();

    let c, e, jd, b;

    if (month < 3) {
        year--;
        month += 12;
    }

    c = 365.25 * year;
    e = 30.6 * month;
    jd = c + e + day - 694039.09; // Julian date relative to Jan 1, 2000
    jd /= 29.53059; // Divide by moon cycle
    b = parseInt(String(jd)); // string round-trip keeps parseInt's exact truncation semantics
    jd -= b;
    b = Math.round(jd * 8);

    if (b >= 8) b = 0;

    const phaseNames = [
        'New Moon 🌑',
        'Waxing Crescent 🌒',
        'First Quarter 🌓',
        'Waxing Gibbous 🌔',
        'Full Moon 🌕',
        'Waning Gibbous 🌖',
        'Last Quarter 🌗',
        'Waning Crescent 🌘'
    ];

    return {
        phase: b,
        phaseName: phaseNames[b],
        illumination: jd // 0-1, fraction of moon illuminated
    };
}

// The disk's shaders are generated from webgpu/materials/moon-kernel.js; re-exported for older imports.
export { moonVertexShader, moonFragmentShader } from './webgpu/materials/MoonMaterial.js';

/** @param {number} [_phase] */
export function createMoon(_phase = 0) {
    const moonGroup = new THREE.Group();

    // Create moon sphere
    const moonGeometry = new THREE.SphereGeometry(0.4, 64, 64); // Increased segment count for smooth shader

    const moonMaterial = createMoonMaterial();

    const moon = new THREE.Mesh(moonGeometry, moonMaterial);
    moon.name = 'MoonMesh';
    moon.castShadow = true;
    moon.receiveShadow = true;
    moonGroup.add(moon);

    return moonGroup;
}

/**
 * Drive the moon disk from the current sun position and moonlight model so the
 * terminator, earthshine, horizon warmth and apparent size all track the real
 * phase, distance and altitude. Used by clock mode and the forecast/timeline
 * vignettes alike.
 * @param {THREE.Object3D} moonGroup
 * @param {THREE.Vector3} sunPosition
 * @param {MoonlightModel|null} [moonlight] Omit to leave the photometric uniforms untouched.
 * @param {{lunar?: import('./sky/eclipses.js').LunarShadowState|null, danjonL?: number}|null} [eclipse]
 *     Earth's shadow on the moon (see `sky/eclipses.js#getLunarShadow`) and the Danjon brightness to paint it with.
 */
export function updateMoonVisuals(moonGroup, sunPosition, moonlight = null, eclipse = null) {
    const moon = moonGroup.getObjectByName('MoonMesh');
    if (!moon) return;

    // Same uniform names on both backends (ShaderMaterial.uniforms / TSL uniform nodes).
    const uniforms = getMoonUniforms(/** @type {THREE.Mesh} */ (moon).material);
    if (uniforms?.uSunPosition) {
        uniforms.uSunPosition.value.copy(sunPosition);
    }
    if (uniforms?.uShadowOffset) {
        const lunar = eclipse?.lunar ?? null;
        const inShadow = getLunarShadowFrame(moonGroup.position, sunPosition, lunar, uniforms.uShadowDir.value);
        uniforms.uShadowOffset.value = inShadow && lunar ? lunar.offsetMoonRadii : 1e3;
        if (inShadow && lunar) {
            uniforms.uUmbraRadius.value = lunar.umbraRadiusMoonRadii;
            uniforms.uPenumbraRadius.value = lunar.penumbraRadiusMoonRadii;
            uniforms.uDanjon.value = eclipse?.danjonL ?? 2;
        }
    }
    if (!moonlight) return;

    if (uniforms?.uBrightness) {
        // Surface brightness is nearly phase-independent (a crescent's lit sliver
        // is as bright per unit area as a full moon's) — the opposition surge is
        // the one real exception, so it only nudges the disk. Extinction is what
        // actually dims a moon sitting low on the horizon.
        const surge = Math.sqrt(Math.max(moonlight.oppositionSurge, 0));
        const surfaceBrightness =
            MOON_DISK_CONFIG.minSurfaceBrightness +
            (MOON_DISK_CONFIG.maxSurfaceBrightness - MOON_DISK_CONFIG.minSurfaceBrightness) * surge;
        const extinctionDimming =
            MOON_DISK_CONFIG.minHorizonBrightness +
            (1 - MOON_DISK_CONFIG.minHorizonBrightness) * moonlight.transmission;
        uniforms.uBrightness.value = surfaceBrightness * extinctionDimming;
    }
    if (uniforms?.uEarthshine) {
        uniforms.uEarthshine.value = moonlight.earthshine;
    }
    if (uniforms?.uWarmth) {
        uniforms.uWarmth.value = moonlight.horizonReddening;
    }

    // Perigee/apogee change the moon's apparent diameter by ~±5%.
    const sizeDelta = Math.max(
        -MOON_DISK_CONFIG.maxApparentSizeDelta,
        Math.min(MOON_DISK_CONFIG.maxApparentSizeDelta, (moonlight.apparentSizeFactor ?? 1) - 1)
    );
    moon.scale.setScalar(1 + sizeDelta);
}

/** @param {THREE.Object3D} moonGroup */
export async function initMoonWebGPU(moonGroup) {
    const moon = moonGroup.getObjectByName('MoonMesh');
    if (moon) {
        /** @type {THREE.Mesh} */ (moon).material = await createMoonMaterialWebGPU();
    }
}

/**
 * @param {THREE.Object3D} moonGroup
 * @param {{x: number, y: number, z: number}} sundialPosition
 * @param {Date} [time]
 */
export function positionMoon(moonGroup, sundialPosition, time = new Date()) {
    // Position moon in orbit around sundial
    const hours = time.getHours() + time.getMinutes() / 60;

    // Moon rises in the evening and sets in the morning
    // Opposite schedule to sun
    const moonAngle = ((hours + 12) / 24) * Math.PI * 2;

    const orbitRadius = 6;
    const moonHeight = 4;

    moonGroup.position.x = sundialPosition.x + Math.cos(moonAngle) * orbitRadius;
    moonGroup.position.y = sundialPosition.y + moonHeight + Math.sin(moonAngle) * 2;
    moonGroup.position.z = sundialPosition.z + Math.sin(moonAngle) * orbitRadius;

    // Make moon look at sundial
    moonGroup.lookAt(sundialPosition.x, sundialPosition.y, sundialPosition.z);
}
