// Aether Architect: Verified
import * as THREE from 'three';
import { getAqiHaze, getUvSunHarshness } from './air-quality.js';
import { getHumidityHaze, getPressureAnomaly } from './moisture-pressure.js';
import { ATMOSPHERE_CONTROLLER_CONFIG } from './atmosphere.js';
import {
    CELESTIAL_CONFIG,
    getAltitudeRadFromPosition,
    getMoonlightModel,
    getSunlightModel
} from './celestialLighting.js';

let previousIntensity = { sun: 0.8, moon: 0.0, ambient: 0.4 };
const transitionSpeed = 0.01; // Slower transition (approx 5s)
/** Share of the way to the target per frame during a replay, where an hour can pass in a few frames. */
export const REPLAY_TRANSITION_SPEED = 0.15;

const clamp = (/** @type {number} */ value, /** @type {number} */ min, /** @type {number} */ max) =>
    Math.max(min, Math.min(max, value));
const lerp = (/** @type {number} */ a, /** @type {number} */ b, /** @type {number} */ t) => a + (b - a) * t;

// Calculate weighted severity (0 = clear, 100 = severe weather)
export const getSeverity = (/** @type {number|undefined} */ weatherCode) => {
    // Unknown codes compare false everywhere and land on "other conditions", as before.
    const code = weatherCode ?? NaN;
    if (code === 0) return 0;
    if (code <= 3) return code * 10;
    if (code >= 95) return 100; // Thunderstorm
    if (code >= 80) return 70; // Heavy rain/snow
    if (code >= 60) return 50; // Rain
    return 30; // Other conditions
};

/**
 * Tuning for the physically-driven celestial lights. Kept here (rather than in
 * celestialLighting.js) because these are scene-intensity choices, not physics.
 */
export const CELESTIAL_LIGHT_CONFIG = {
    /** Directional intensity of a mean-distance full moon at the zenith. */
    fullMoonIntensity: 0.62,
    /** Neutral moonlight, the colour a bright full moon lands on. */
    moonNeutralColor: 0xe8e6ff,
    /** Where the Purkinje shift takes a dim crescent's light. */
    moonCoolColor: 0x415a93,
    /** Where atmospheric extinction takes a moon near the horizon. */
    moonHorizonColor: 0xd8a070,
    moonCoolStrength: 0.85,
    moonHorizonStrength: 0.5,
    /**
     * Exponents softening the LUT transmittance tint before it multiplies the
     * light colour: the raw horizon tint is nearly pure red, which reads as a
     * stage gel once tone-mapped. <1 keeps the hue, eases the saturation.
     */
    lutSunTintExponent: 0.75,
    lutMoonTintExponent: 0.5,
    /** Weights of the weather terms in the extra low-level haze fed to the LUT atmosphere. */
    lutHazeOvercast: 0.6,
    lutHazeSeverity: 0.5,
    lutHazeHumidity: 0.3
};

/**
 * @param {[number, number, number]} tint
 * @param {number} exponent
 */
function tintColor(tint, exponent) {
    return new THREE.Color(Math.pow(tint[0], exponent), Math.pow(tint[1], exponent), Math.pow(tint[2], exponent));
}

/**
 * Compute day/night factor from sun altitude (Y in scene units).
 * Extended civil twilight range, eased with a smoothstep so the day→night
 * handover is continuous in its first derivative: a linear ramp kinks visibly
 * at both twilight edges as the sun/ambient crossfade starts and stops.
 * @param {number} sunY
 * @returns {number} 0 at full night, 1 at full day.
 */
export function getDayFactor(sunY) {
    const twilightRange = 6.0;
    if (sunY <= -twilightRange) return 0;
    if (sunY >= twilightRange) return 1;
    const t = (sunY + twilightRange) / (twilightRange * 2);
    return t * t * (3 - 2 * t);
}

/**
 * @param {Date|null} [date]
 * @param {number} [lat]
 */
function getSeasonalWarmth(date = new Date(), lat = 40.7128) {
    const d = date instanceof Date ? date : new Date(/** @type {any} */ (date));
    const start = new Date(d.getFullYear(), 0, 0);
    const dayOfYear = Math.floor((d.getTime() - start.getTime()) / 86400000);
    const northernWarmth = (Math.sin(((dayOfYear - 80) / 365) * Math.PI * 2) + 1) / 2;
    return lat < 0 ? 1 - northernWarmth : northernWarmth;
}

function getVisibilityHaze(visibility = 10000) {
    if (visibility == null) return 0;
    return clamp(1 - (visibility - 2000) / 10000, 0, 1);
}

/**
 * Forecast-day atmosphere controls for the Three Sky shader and lights.
 * This is intentionally opt-in: clock mode omits weatherSnap.atmosphere and
 * keeps the established live lighting formula.
 * @param {WeatherSnapshot} weatherSnap
 * @param {{sunPosition?: {y: number}}|null} [astroData]
 * @param {{date?: Date|null, lat?: number}} [options]
 * @returns {AtmosphereUniforms}
 */
export function deriveDailyAtmosphere(weatherSnap, astroData = null, options = {}) {
    const cloud = clamp(weatherSnap?.cloudCover ?? 50, 0, 100);
    const cloudFactor = cloud / 100;
    const code = weatherSnap?.weatherCode ?? 0;
    const severity = clamp(weatherSnap?.severity ?? getSeverity(code), 0, 100) / 100;
    const visibility = weatherSnap?.visibility ?? 10000;
    const humidityHaze = getHumidityHaze(weatherSnap?.humidity);
    const haze = clamp(
        getVisibilityHaze(visibility) * 0.75 + cloudFactor * 0.35 + severity * 0.4 + humidityHaze * 0.3,
        0,
        1
    );
    const seasonalWarmth = getSeasonalWarmth(options.date, options.lat ?? 40.7128);

    const sunY = astroData?.sunPosition?.y ?? 0;
    const dayFactor = getDayFactor(sunY);
    const lowSunFactor = dayFactor > 0 ? clamp(1 - sunY / 12, 0, 1) : 0;
    const overcastFactor = clamp((cloudFactor - 0.55) / 0.45, 0, 1);
    const brokenCloudFactor = cloudFactor > 0.25 && cloudFactor < 0.75 ? 1 : 0;

    const clearBlueBoost = (1 - cloudFactor) * (0.75 + seasonalWarmth * 0.25);
    const stormCooling = code >= 95 ? 1 : 0;
    const snowCooling = code >= 70 && code <= 77 ? 1 : 0;

    return {
        turbidity: clamp(lerp(2.2, 9.5, cloudFactor) + haze * 9.5 + severity * 7.0 + lowSunFactor * 2.0, 2, 28),
        rayleigh: clamp(lerp(1.25, 4.2, clearBlueBoost) - severity * 1.0 - overcastFactor * 0.8, 0.55, 4.5),
        mieCoefficient: clamp(
            0.0035 + haze * 0.05 + cloudFactor * 0.018 + lowSunFactor * brokenCloudFactor * 0.018,
            0.002,
            0.09
        ),
        mieDirectionalG: clamp(0.68 + haze * 0.12 + lowSunFactor * brokenCloudFactor * 0.06, 0.62, 0.86),
        sunIntensityMultiplier: clamp(
            (0.78 + seasonalWarmth * 0.18) * (1 - overcastFactor * 0.45) * (1 - severity * 0.35),
            0.18,
            1.15
        ),
        ambientIntensityMultiplier: clamp(0.82 + overcastFactor * 0.55 + haze * 0.18, 0.72, 1.45),
        moonIntensityMultiplier: clamp((1 - cloudFactor * 0.85) * (1 - haze * 0.35), 0.05, 1),
        shadowRadius: lerp(0.8, 6.0, clamp(overcastFactor * 0.75 + haze * 0.35 + severity * 0.35, 0, 1)),
        fogDensityMultiplier: clamp(0.75 + haze * 1.6 + severity * 0.7, 0.75, 3.0),
        skyFogColor: new THREE.Color(0x9fb4ca).lerp(
            new THREE.Color(0x7f8791),
            clamp(overcastFactor + severity * 0.5, 0, 1)
        ),
        sunColor: new THREE.Color(0xfff2c8)
            .lerp(new THREE.Color(0xffb36a), lowSunFactor * (1 - overcastFactor) * 0.55)
            .lerp(new THREE.Color(0xdde7f2), overcastFactor * 0.5 + snowCooling * 0.3)
            .lerp(new THREE.Color(0xbcc8ff), stormCooling * 0.35),
        ambientColor: new THREE.Color(0xffffff)
            .lerp(new THREE.Color(0x8d98a8), overcastFactor * 0.75)
            .lerp(new THREE.Color(0x667089), severity * 0.45)
    };
}

/**
 * Core lighting application for a *single* weather snapshot (used by both
 * the classic triple blend and the new 10-day forecast vignettes).
 * weatherSnap may contain: cloudCover, weatherCode, windSpeed, visibility, severity.
 * @param {THREE.Scene|null} scene
 * @param {THREE.DirectionalLight|null} sunLight
 * @param {THREE.DirectionalLight|null} moonLight
 * @param {THREE.AmbientLight} ambientLight
 * @param {any} sky The sky mesh; may carry `userData.atmosphereController` / `userData.analyticMaterial`.
 * @param {WeatherSnapshot} weatherSnap
 * @param {any} astroData AstroSnapshot-like: sun/moon models, moon illumination and distance.
 * @param {number} [transition] Share of the way to the target covered per frame.
 */
export function updateSingleWeatherLighting(
    scene,
    sunLight,
    moonLight,
    ambientLight,
    sky,
    weatherSnap,
    astroData,
    transition = transitionSpeed
) {
    if (!weatherSnap) return;

    const sunY = sunLight ? sunLight.position.y : 0;
    const dayFactor = getDayFactor(sunY);

    const cloud = weatherSnap.cloudCover ?? 50;
    const code = weatherSnap.weatherCode ?? 0;
    const wind = weatherSnap.windSpeed ?? 0;
    const vis = weatherSnap.visibility ?? 10000;
    const sev = weatherSnap.severity !== undefined ? weatherSnap.severity : getSeverity(code);
    const uvIndex = weatherSnap.uvIndex ?? 0;
    const aqiHaze = getAqiHaze(weatherSnap.aqi);
    // Moisture and barometric cues: muggy air thickens haze, low pressure adds
    // a touch of the "heavy air" a storm system brings ahead of it.
    const humidityHaze = getHumidityHaze(weatherSnap.humidity);
    const pressureAnomaly = getPressureAnomaly(weatherSnap.pressure);
    const lowPressureHeaviness = Math.max(0, -pressureAnomaly);
    const atmosphere = weatherSnap.atmosphere || null;
    const localTransitionSpeed = atmosphere ? 0.045 : transition;

    // --- SUN LIGHTING ---
    // High UV (WHO "High" starts at 6) subtly intensifies sun glare and haze.
    const uvHarshness = getUvSunHarshness(uvIndex);
    const baseSunIntensity = 2.0;
    const cloudSunFactor = 1 - (cloud / 100) * 0.4;
    const severityFactor = 1 - (sev / 100) * 0.4;
    // Earth's orbital eccentricity: ~±3.4% of irradiance between perihelion
    // (early January) and aphelion (early July). Deliberately subtle, but it
    // applies in clock, forecast and timeline modes alike since every one of
    // them reaches the lights through this function.
    const sunlightModel =
        astroData?.sunlight ??
        (weatherSnap.time ? getSunlightModel(weatherSnap.time, getAltitudeRadFromPosition(sunLight?.position)) : null);
    const solarIrradianceFactor = sunlightModel?.irradianceFactor ?? 1;
    // A solar eclipse takes the hidden fraction of the disk out of the light,
    // so the scene dims and the sundial's shadow fades with it.
    const solarEclipseFactor = sunlightModel?.eclipseFactor ?? 1;
    const targetSunIntensity =
        baseSunIntensity *
        cloudSunFactor *
        severityFactor *
        dayFactor *
        solarIrradianceFactor *
        solarEclipseFactor *
        (atmosphere?.sunIntensityMultiplier ?? 1) *
        uvHarshness.sunIntensityMultiplier;

    // --- PHYSICAL ATMOSPHERE (medium/high tiers) ---
    /** @type {import('./atmosphere.js').AtmosphereController|null} */
    const atmosphereController = sky?.userData?.atmosphereController?.active ? sky.userData.atmosphereController : null;
    /** @type {[number, number, number]|null} */
    let moonLutTint;

    // --- MOON LIGHTING ---
    let targetMoonIntensity = 0;
    let targetMoonColor = new THREE.Color(0x8899cc);

    if (astroData && moonLight) {
        // The moonlight model supplies the phase curve (a half moon is ~1/11th
        // of a full moon, not 1/2), the super/micromoon distance swing and the
        // atmospheric extinction that fades the moon continuously as it sets.
        const moonModel =
            astroData.moonlight ??
            getMoonlightModel(astroData.moonIllumination, {
                altitudeRad: getAltitudeRadFromPosition(moonLight.position),
                distanceKm: astroData.moonDistanceKm
            });

        const cloudMoonFactor = 1 - (cloud / 100) * 0.9;

        // Medium/high tiers read the Hillaire transmittance LUT (aerosol-aware);
        // low keeps the model's Kasten–Young transmission.
        const moonLut = atmosphereController?.getBodyTransmittance(getAltitudeRadFromPosition(moonLight.position));
        moonLutTint = moonLut?.tint ?? null;
        const moonTransmission = moonLut ? moonLut.transmission : moonModel.transmission;
        targetMoonIntensity =
            CELESTIAL_LIGHT_CONFIG.fullMoonIntensity *
            Math.pow(moonModel.oppositionSurge, CELESTIAL_CONFIG.moonPerceptualExponent) *
            moonModel.distanceFactor *
            moonTransmission *
            (moonModel.eclipseFactor ?? 1) *
            cloudMoonFactor *
            (atmosphere?.moonIntensityMultiplier ?? 1);

        // Colour follows the same two physical drivers: the Purkinje shift sends
        // dim phases blue, extinction sends a low moon amber.
        targetMoonColor
            .set(CELESTIAL_LIGHT_CONFIG.moonNeutralColor)
            .lerp(
                new THREE.Color(CELESTIAL_LIGHT_CONFIG.moonCoolColor),
                moonModel.coolShift * CELESTIAL_LIGHT_CONFIG.moonCoolStrength
            );
        if (moonLutTint) {
            targetMoonColor.multiply(tintColor(moonLutTint, CELESTIAL_LIGHT_CONFIG.lutMoonTintExponent));
        } else {
            targetMoonColor.lerp(
                new THREE.Color(CELESTIAL_LIGHT_CONFIG.moonHorizonColor),
                moonModel.horizonReddening * CELESTIAL_LIGHT_CONFIG.moonHorizonStrength
            );
        }

        if (sev > 50) {
            targetMoonColor.lerp(new THREE.Color(0x2a2a35), 0.6);
        }
    }

    // Update Sky Shader
    if (atmosphereController && sunLight) {
        const overcast = clamp((cloud / 100 - 0.55) / 0.45, 0, 1);
        atmosphereController.update({
            sunPosition: sunLight.position,
            moonPosition: moonLight?.position ?? null,
            moonBrightness: clamp(targetMoonIntensity / CELESTIAL_LIGHT_CONFIG.fullMoonIntensity, 0, 1),
            aerosol: weatherSnap.aerosol ?? null,
            weatherHaze: clamp(
                overcast * CELESTIAL_LIGHT_CONFIG.lutHazeOvercast +
                    (sev / 100) * CELESTIAL_LIGHT_CONFIG.lutHazeSeverity +
                    humidityHaze * CELESTIAL_LIGHT_CONFIG.lutHazeHumidity,
                0,
                1
            )
        });
    }

    if (sky) {
        // The analytic material keeps its uniforms current on every tier, so a
        // tier switch back to low lands on the right sky at once.
        const uniforms = (sky.userData?.analyticMaterial ?? sky.material).uniforms;

        let scatteringSource = sunLight && sunLight.position ? sunLight.position.clone() : new THREE.Vector3(0, 1, 0);
        if (scatteringSource.y < -0.1 && moonLight && moonLight.position.y > 0) {
            scatteringSource.copy(moonLight.position);
        }

        uniforms['sunPosition'].value.copy(scatteringSource).normalize();

        const targetTurbidity = atmosphere?.turbidity ?? 2.0 + (cloud / 100) * 10.0 + (sev / 100) * 18.0;
        uniforms['turbidity'].value = targetTurbidity;

        const targetRayleigh = atmosphere?.rayleigh ?? 3.0 - (sev / 100) * 2.2;
        uniforms['rayleigh'].value = targetRayleigh;

        const targetMie = (atmosphere?.mieCoefficient ?? 0.005 + (cloud / 100) * 0.05) + uvHarshness.mieBoost;
        uniforms['mieCoefficient'].value = targetMie;

        uniforms['mieDirectionalG'].value = atmosphere?.mieDirectionalG ?? 0.7;
        sky.userData.atmosphere = {
            turbidity: targetTurbidity,
            rayleigh: targetRayleigh,
            mieCoefficient: targetMie,
            mieDirectionalG: uniforms['mieDirectionalG'].value
        };
    }

    // Update Fog (single snap uses its own visibility if present)
    if (scene && scene.fog) {
        // The app's scene fog is always FogExp2 (see rendering.js); `density` only exists there.
        const fog = /** @type {THREE.FogExp2} */ (scene.fog);
        let visibilityFactor = 0;
        if (vis < 2000) {
            visibilityFactor = 1.0 - vis / 2000;
        }
        let targetFogDensity =
            (0.0001 + (cloud / 100) * 0.005 + (sev / 100) * 0.03 + visibilityFactor * 0.05) *
                (atmosphere?.fogDensityMultiplier ?? 1) +
            aqiHaze * 0.02 +
            humidityHaze * 0.012 +
            lowPressureHeaviness * 0.008;
        if (targetFogDensity > 0.03) targetFogDensity = 0.03;

        // High tier: aerial perspective in the atmosphere's own horizon colour,
        // thickened by its ground-level extinction (i.e. by the aerosol).
        const aerial = atmosphereController?.getAerialPerspective() ?? null;
        if (aerial) targetFogDensity = Math.min(0.03, targetFogDensity + aerial.density);

        fog.density += (targetFogDensity - fog.density) * Math.max(0.05, localTransitionSpeed);

        const fogColor = atmosphere?.skyFogColor
            ? new THREE.Color().copy(atmosphere.skyFogColor)
            : new THREE.Color().copy(ambientLight.color).multiplyScalar(0.8);
        // High AQI tints the fog toward a brown-grey smog haze; high humidity
        // toward a cooler, moist grey-blue mist instead.
        if (aqiHaze > 0) fogColor.lerp(new THREE.Color(0x8a7a5c), aqiHaze * 0.6);
        if (humidityHaze > 0) fogColor.lerp(new THREE.Color(0xb9c9d6), humidityHaze * 0.4);
        if (aerial) fogColor.lerp(aerial.color, ATMOSPHERE_CONTROLLER_CONFIG.aerialColorBlend);
        fog.color.lerp(fogColor, localTransitionSpeed);
    }

    // Ambient target
    const nightAmbient = 0.05;
    const dayAmbient = 0.5;
    // Skylight is sunlight too: under totality the sky goes deep twilight blue.
    const targetAmbientIntensity =
        nightAmbient + (dayAmbient - nightAmbient) * dayFactor * Math.pow(solarEclipseFactor, 0.6);

    // Sun color (single uses the snap's code + cloud)
    let targetSunColor;
    if (atmosphere?.sunColor) {
        targetSunColor = atmosphere.sunColor.clone();
    } else if (code >= 95) {
        targetSunColor = new THREE.Color(0xccccff);
    } else if (code >= 70 && code <= 77) {
        targetSunColor = new THREE.Color(0xf0f8ff);
    } else if (code >= 60) {
        targetSunColor = new THREE.Color(0xddeeff);
    } else if (cloud > 70) {
        targetSunColor = new THREE.Color(0xeeeeee);
    } else if (cloud > 40) {
        targetSunColor = new THREE.Color(0xfffae0);
    } else {
        targetSunColor = new THREE.Color(0xfff0c0);
    }

    // Horizon tint. LUT tiers: the transmittance LUT's own colour, which is
    // where aerosol reddens (smoke) or yellows (dust) the sunlight. Low tier:
    // the hand-tuned sunset ramp.
    const sunLut =
        atmosphereController && sunLight
            ? atmosphereController.getBodyTransmittance(getAltitudeRadFromPosition(sunLight.position))
            : null;
    if (sunLut && sunLight && sunLight.position.y >= 0) {
        targetSunColor.multiply(tintColor(sunLut.tint, CELESTIAL_LIGHT_CONFIG.lutSunTintExponent));
    } else if (cloud < 70 && code < 60 && sunLight) {
        const sY = sunLight.position.y;
        if (sY >= 0 && sY < 10) {
            const sunsetColor = new THREE.Color(0xffaa55);
            const sunsetFactor = 1.0 - sY / 10.0;
            targetSunColor.lerp(sunsetColor, sunsetFactor * 0.7);
        } else if (sY < 0 && sY > -6) {
            const sunsetColor = new THREE.Color(0xffaa55);
            const duskColor = new THREE.Color(0x8855aa);
            const t = Math.abs(sY) / 6.0;
            const base = new THREE.Color().copy(targetSunColor).lerp(sunsetColor, 0.7);
            targetSunColor.copy(base).lerp(duskColor, t);
        }
    }

    // Ambient color
    let targetAmbientColor;
    if (atmosphere?.ambientColor) {
        targetAmbientColor = atmosphere.ambientColor.clone();
    } else if (sev > 70) {
        targetAmbientColor = new THREE.Color(0x333355);
    } else if (sev > 40) {
        targetAmbientColor = new THREE.Color(0x555577);
    } else if (cloud > 60) {
        targetAmbientColor = new THREE.Color(0x888899);
    } else {
        targetAmbientColor = new THREE.Color(0xffffff);
    }

    if (dayFactor < 0.5) {
        const nightColor = new THREE.Color(0x111122);
        const duskColor = new THREE.Color(0x6a4a7c);
        if (dayFactor > 0.2) {
            const t = (0.5 - dayFactor) / 0.3;
            targetAmbientColor.lerp(duskColor, t);
        } else {
            const t = (0.2 - dayFactor) / 0.2;
            targetAmbientColor.copy(duskColor).lerp(nightColor, t);
        }
    }

    // Transitions + flicker (use provided snap wind)
    const adjustedAmbientIntensity = targetAmbientIntensity * (atmosphere?.ambientIntensityMultiplier ?? 1);
    previousIntensity.sun += (targetSunIntensity - previousIntensity.sun) * localTransitionSpeed;
    previousIntensity.ambient += (adjustedAmbientIntensity - previousIntensity.ambient) * localTransitionSpeed;
    previousIntensity.moon += (targetMoonIntensity - previousIntensity.moon) * localTransitionSpeed;

    let flicker = 1.0;
    if (wind > 20) {
        const time = performance.now() * 0.001;
        const noise = Math.sin(time * 10) * 0.5 + Math.sin(time * 23) * 0.3 + Math.sin(time * 41) * 0.2;
        const magnitude = Math.min(0.1, (wind - 20) * 0.002);
        flicker = 1.0 + noise * magnitude;
    }

    if (sunLight) {
        sunLight.intensity = previousIntensity.sun * flicker;
        sunLight.color.lerp(targetSunColor, localTransitionSpeed);
        if (sunLight.shadow && atmosphere?.shadowRadius != null) {
            sunLight.shadow.radius += (atmosphere.shadowRadius - sunLight.shadow.radius) * localTransitionSpeed;
        }
    }
    if (ambientLight) {
        ambientLight.intensity = previousIntensity.ambient * flicker;
        ambientLight.color.lerp(targetAmbientColor, localTransitionSpeed);
    }
    if (moonLight) {
        moonLight.intensity = previousIntensity.moon * flicker;
        moonLight.color.lerp(targetMoonColor, localTransitionSpeed);
    }
}

/**
 * Original triple-blend entry point (used by clock mode 3-zone).
 * Computes weighted values then delegates to the single applicator.
 * @param {THREE.Scene|null} scene
 * @param {THREE.DirectionalLight|null} sunLight
 * @param {THREE.DirectionalLight|null} moonLight
 * @param {THREE.AmbientLight} ambientLight
 * @param {any} sky
 * @param {{past?: WeatherSnapshot|null, current?: WeatherSnapshot|null, forecast?: WeatherSnapshot|null}} weatherData
 * @param {any} astroData
 * @param {number} [transition] Share of the way to the target covered per frame.
 */
export function updateWeatherLighting(
    scene,
    sunLight,
    moonLight,
    ambientLight,
    sky,
    weatherData,
    astroData,
    transition = transitionSpeed
) {
    if (!weatherData) return;

    const pastWeight = 0.2;
    const currentWeight = 0.5;
    const forecastWeight = 0.3;

    const pastCloud = weatherData.past?.cloudCover || 50;
    const currentCloud = weatherData.current?.cloudCover || 50;
    const forecastCloud = weatherData.forecast?.cloudCover || 50;

    const currentCode = weatherData.current?.weatherCode || 0;

    const weightedCloud = pastCloud * pastWeight + currentCloud * currentWeight + forecastCloud * forecastWeight;

    const getSev = (/** @type {WeatherSnapshot|null|undefined} */ data) =>
        data && data.severity !== undefined ? data.severity : getSeverity(data?.weatherCode || 0);
    const weightedSeverity =
        getSev(weatherData.past) * pastWeight +
        getSev(weatherData.current) * currentWeight +
        getSev(weatherData.forecast) * forecastWeight;

    const getWind = (/** @type {WeatherSnapshot|null|undefined} */ data) => data?.windSpeed || 0;
    const weightedWind =
        getWind(weatherData.past) * pastWeight +
        getWind(weatherData.current) * currentWeight +
        getWind(weatherData.forecast) * forecastWeight;

    const getHumidity = (/** @type {WeatherSnapshot|null|undefined} */ data) => data?.humidity ?? 50;
    const weightedHumidity =
        getHumidity(weatherData.past) * pastWeight +
        getHumidity(weatherData.current) * currentWeight +
        getHumidity(weatherData.forecast) * forecastWeight;

    const getPressure = (/** @type {WeatherSnapshot|null|undefined} */ data) => data?.pressure ?? 1013.25;
    const weightedPressure =
        getPressure(weatherData.past) * pastWeight +
        getPressure(weatherData.current) * currentWeight +
        getPressure(weatherData.forecast) * forecastWeight;

    // Build a "representative" snap for the applicator (color decisions lean on current)
    const repSnap = {
        cloudCover: weightedCloud,
        weatherCode: currentCode,
        windSpeed: weightedWind,
        visibility: (weatherData.current && weatherData.current.visibility) || 10000,
        severity: weightedSeverity,
        uvIndex: weatherData.current?.uvIndex ?? 0,
        aqi: weatherData.current?.aqi ?? null,
        pollenIntensity: weatherData.current?.pollenIntensity ?? 0,
        humidity: weightedHumidity,
        pressure: weightedPressure,
        aerosol: weatherData.current?.aerosol ?? null
    };

    // Reuse the single implementation for actual application + sky/fog/transitions.
    // Note: the single fn recomputes dayFactor internally from sunY; we already have it but it's cheap.
    updateSingleWeatherLighting(scene, sunLight, moonLight, ambientLight, sky, repSnap, astroData, transition);
}
