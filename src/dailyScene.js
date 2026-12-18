import * as THREE from 'three';
import { updateSingleWeatherLighting, getSeverity, deriveDailyAtmosphere } from './weatherLighting.js';
import { updateMoonVisuals } from './moonPhase.js';
import { AstronomyService } from './astronomy.js';
import { buildWeatherEffectConfig } from './effects/weather-effects.js';
import { hasLayerData } from './sky/cloud-layers.js';

const DEFAULT_LOCATION = { lat: 40.7128, lon: -74.006 };

/**
 * @typedef {Object} DailyScenePreset
 * @property {number} particleDeltaScale
 * @property {number} groundRadius
 * @property {number} horizonRadius
 * @property {number} animateEveryMs
 */

/** @type {Record<string, DailyScenePreset>} */
const QUALITY_PRESETS = {
    thumbnail: {
        particleDeltaScale: 0.55,
        groundRadius: 9,
        horizonRadius: 11,
        animateEveryMs: 66
    },
    focused: {
        particleDeltaScale: 1,
        groundRadius: 14,
        horizonRadius: 18,
        animateEveryMs: 0
    }
};

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

/**
 * @param {{date?: Date|string}|null|undefined} day
 * @returns {Date}
 */
function getDayDate(day) {
    if (day?.date instanceof Date) return new Date(day.date);
    if (typeof day?.date === 'string') return new Date(`${day.date}T00:00:00`);
    return new Date();
}

/**
 * @param {{windDirection?: number, windDir?: number, wind_direction_10m_dominant?: number}|null|undefined} input
 * @returns {number}
 */
function getWindDirection(input) {
    return input?.windDirection ?? input?.windDir ?? input?.wind_direction_10m_dominant ?? 0;
}

/** @param {number} code */
function weatherCodeImpliesRain(code) {
    return (code >= 51 && code < 71) || (code >= 80 && code < 90) || code >= 95;
}

/** @param {number} code */
function weatherCodeImpliesSnow(code) {
    return code >= 71 && code < 80;
}

/**
 * @param {string} [quality]
 * @returns {DailyScenePreset}
 */
export function getDailyScenePreset(quality = 'focused') {
    return QUALITY_PRESETS[quality] || QUALITY_PRESETS.focused;
}

/**
 * @param {TimelineDayData|DailyForecastDay} day
 * @param {import('./astronomy.js').AstronomyService} astronomyService
 * @param {number} lat
 * @param {number} lon
 * @param {Date|string|number|null} [representativeTime]
 * @returns {Date}
 */
export function getRepresentativeTimeForDailyScene(day, astronomyService, lat, lon, representativeTime = null) {
    if (representativeTime instanceof Date) return new Date(representativeTime);
    if (typeof representativeTime === 'string' || typeof representativeTime === 'number') {
        const parsed = new Date(representativeTime);
        if (Number.isFinite(parsed.getTime())) return parsed;
    }

    const baseDate = getDayDate(day);
    const today = new Date();
    const sameLocalDay =
        baseDate.getFullYear() === today.getFullYear() &&
        baseDate.getMonth() === today.getMonth() &&
        baseDate.getDate() === today.getDate();

    if (sameLocalDay) {
        const contextual = new Date(baseDate);
        contextual.setHours(today.getHours(), today.getMinutes(), today.getSeconds(), 0);
        return contextual;
    }

    return astronomyService.getSolarNoon(baseDate, lat, lon);
}

/**
 * @param {TimelineDayData|DailyForecastDay|null|undefined} day
 * @param {Date|null} [representativeTime]
 * @returns {WeatherSnapshot & {effectConfig: EffectConfig}}
 */
export function buildDailySceneSnapshot(day, representativeTime = null) {
    // day may come from either the 21-day timeline or the 10-day forecast strip,
    // which use different field names for some overlapping concepts (e.g.
    // cloudCover vs meanCloudCover) — read defensively from the union of both,
    // plus a few legacy field-name fallbacks kept for older cached payloads.
    const source =
        /**
         * @type {Partial<TimelineDayData> & Partial<DailyForecastDay> &
         *   {meanCloudCover?: number, windSpeed?: number, precipitationSum?: number, temperature?: number}}
         */
        (day || {});
    const hour = representativeTime instanceof Date ? representativeTime.getHours() : 12;
    const hourly =
        /** @type {Partial<TimelineHourlyPoint> & Partial<WeatherSnapshot>} */
        (
            Array.isArray(source.hourly) && source.hourly.length
                ? source.hourly.reduce((best, item) => {
                      const itemDate = item?.time ? new Date(item.time) : null;
                      const itemHour = itemDate && Number.isFinite(itemDate.getTime()) ? itemDate.getHours() : hour;
                      const bestDate = best?.time ? new Date(best.time) : null;
                      const bestHour = bestDate && Number.isFinite(bestDate.getTime()) ? bestDate.getHours() : hour;
                      return Math.abs(itemHour - hour) < Math.abs(bestHour - hour) ? item : best;
                  }, source.hourly[0])
                : {}
        );

    const weatherCode = source.weatherCode ?? hourly.weatherCode ?? 0;
    const cloudCover = clamp(hourly.cloudCover ?? source.cloudCover ?? source.meanCloudCover ?? 35, 0, 100);
    const windSpeed = hourly.windSpeed ?? source.windSpeed ?? source.windSpeedMax ?? 0;
    const windDirection = getWindDirection(hourly) || getWindDirection(source);
    const visibility = hourly.visibility ?? source.visibility ?? 10000;
    const precipSum = source.precipSum ?? source.precipitationSum ?? hourly.precipitation ?? 0;
    const rain = source.rainSum ?? hourly.rain ?? (weatherCodeImpliesRain(weatherCode) ? precipSum : 0);
    const showers = source.showersSum ?? hourly.showers ?? 0;
    const snowfall = source.snowfallSum ?? hourly.snowfall ?? (weatherCodeImpliesSnow(weatherCode) ? precipSum : 0);

    // The measured low / mid / high split (#194), so the vignette's clouds stack like the day's.
    /** @type {{cloudCoverLow?: number, cloudCoverMid?: number, cloudCoverHigh?: number}} */
    const layers = hasLayerData(/** @type {WeatherSnapshot} */ (hourly))
        ? {
              cloudCoverLow: hourly.cloudCoverLow,
              cloudCoverMid: hourly.cloudCoverMid,
              cloudCoverHigh: hourly.cloudCoverHigh
          }
        : source.cloudLayers
          ? {
                cloudCoverLow: source.cloudLayers.low * 100,
                cloudCoverMid: source.cloudLayers.mid * 100,
                cloudCoverHigh: source.cloudLayers.high * 100
            }
          : {};

    const rainIntensity = clamp((rain + showers) / 8 + (weatherCodeImpliesRain(weatherCode) ? 0.18 : 0), 0, 1);
    const snowIntensity = clamp(snowfall / 4 + (weatherCodeImpliesSnow(weatherCode) ? 0.25 : 0), 0, 1);
    const fogIntensity = weatherCode === 45 || weatherCode === 48 ? 1 : clamp(1 - visibility / 2000, 0, 1);

    return {
        weatherCode,
        cloudCover,
        ...layers,
        windSpeed,
        windDirection,
        visibility,
        temp: hourly.temp ?? source.tempMax ?? source.temperature ?? undefined,
        severity: getSeverity(weatherCode),
        rain,
        showers,
        snowfall,
        rainIntensity,
        snowIntensity,
        fogIntensity,
        effectConfig: buildWeatherEffectConfig({
            weatherCode,
            cloudCover,
            windSpeed,
            windDirection,
            visibility,
            rain,
            showers,
            snowfall,
            rainIntensity,
            snowIntensity,
            fogIntensity
        })
    };
}

/**
 * @typedef {Object} DailySceneOptions
 * @property {THREE.Scene} [scene]
 * @property {Awaited<ReturnType<typeof import('./scene-objects.js').setupSky>>|null} [sky]
 * @property {ReturnType<typeof import('./sundial.js').createSundial>|null} [sundial]
 * @property {ReturnType<typeof import('./moonPhase.js').createMoon>|null} [moonGroup]
 * @property {import('./effects/weather-effects.js').WeatherEffects|null} [weatherEffects]
 * @property {THREE.DirectionalLight|null} [sunLight]
 * @property {THREE.DirectionalLight|null} [moonLight]
 * @property {THREE.AmbientLight|null} [ambientLight]
 * @property {AstronomyService} [astronomyService]
 * @property {number|null} [lat]
 * @property {number|null} [lon]
 * @property {EffectQuality} [quality]
 */

export class DailyScene {
    /** @param {DailySceneOptions} [options] */
    constructor(options = {}) {
        this.scene = options.scene;
        this.sky = options.sky || null;
        this.sundial = options.sundial || null;
        this.moonGroup = options.moonGroup || null;
        this.weatherEffects = options.weatherEffects || null;
        this.sunLight = options.sunLight || null;
        this.moonLight = options.moonLight || null;
        this.ambientLight = options.ambientLight || null;
        this.astronomyService = options.astronomyService || new AstronomyService();
        this.lat = options.lat ?? DEFAULT_LOCATION.lat;
        this.lon = options.lon ?? DEFAULT_LOCATION.lon;
        this.quality = options.quality || 'focused';
        this.preset = getDailyScenePreset(this.quality);
        this.enabled = false;
        /** @type {TimelineDayData|DailyForecastDay|null} */
        this.day = null;
        /** @type {Date|null} */
        this.representativeTime = null;
        /** @type {(WeatherSnapshot & {effectConfig: EffectConfig})|null} */
        this.snapshot = null;
        this._lastAnimatedAt = 0;
        /** @type {THREE.Object3D[]} */
        this._ownedObjects = [];
        /** @type {THREE.Group|undefined} */
        this.groundGroup = undefined;

        if (this.scene) {
            this.groundGroup = this._createGround();
            this.groundGroup.visible = false;
            this.scene.add(this.groundGroup);
            this._ownedObjects.push(this.groundGroup);
        }
    }

    /**
     * @param {number|null|undefined} lat
     * @param {number|null|undefined} lon
     */
    setLocation(lat, lon) {
        this.lat = lat ?? this.lat;
        this.lon = lon ?? this.lon;
    }

    /** @param {EffectQuality} quality */
    setQuality(quality) {
        this.quality = quality;
        this.preset = getDailyScenePreset(quality);
    }

    /**
     * @param {TimelineDayData|DailyForecastDay} day
     * @param {{lat?: number|null, lon?: number|null, hour?: number, representativeTime?: Date|string|number|null}} [options]
     */
    setDay(day, options = {}) {
        this.day = day;
        this.setLocation(options.lat, options.lon);
        this.representativeTime = getRepresentativeTimeForDailyScene(
            day,
            this.astronomyService,
            this.lat,
            this.lon,
            options.representativeTime
        );
        if (typeof options.hour === 'number') {
            this.setHour(options.hour);
        } else {
            this.snapshot = buildDailySceneSnapshot(day, this.representativeTime);
        }
        return this.snapshot;
    }

    /** @param {number} hour */
    setHour(hour) {
        const base = getDayDate(this.day);
        const clampedHour = clamp(hour, 0, 23.99);
        base.setHours(Math.floor(clampedHour), Math.floor((clampedHour % 1) * 60), 0, 0);
        this.representativeTime = base;
        this.snapshot = buildDailySceneSnapshot(this.day, this.representativeTime);
        return this.representativeTime;
    }

    /** @param {boolean} enabled */
    setEnabled(enabled) {
        this.enabled = enabled;
        if (this.groundGroup) this.groundGroup.visible = enabled;
        this.weatherEffects?.setVignetteMode?.(enabled);
    }

    update(delta = 0.016) {
        if (!this.enabled || !this.day) return null;
        const day = this.day;
        // setDay() always sets the representative time together with the day.
        const repTime = /** @type {Date} */ (this.representativeTime);

        const now = performance.now?.() ?? Date.now();
        if (this.preset.animateEveryMs && now - this._lastAnimatedAt < this.preset.animateEveryMs) {
            return this.snapshot;
        }
        this._lastAnimatedAt = now;

        const astro = this.astronomyService.getPositionsForDate(repTime, this.lat, this.lon, 20);
        const baseSnap = this.snapshot || buildDailySceneSnapshot(day, repTime);
        const snap = {
            ...baseSnap,
            quality: this.quality,
            effectConfig: buildWeatherEffectConfig(baseSnap, this.quality),
            atmosphere: deriveDailyAtmosphere(baseSnap, astro, {
                date: repTime,
                lat: this.lat
            })
        };

        if (this.sunLight) this.sunLight.position.copy(astro.sunPosition);
        if (this.moonLight) this.moonLight.position.copy(astro.moonPosition);
        if (this.moonGroup) {
            this.moonGroup.position.copy(astro.moonPosition);
            this.moonGroup.lookAt(0, 0, 0);
            // Scrubbed days get the same phase-driven terminator, earthshine and
            // apparent size as clock mode.
            updateMoonVisuals(this.moonGroup, astro.sunPosition, astro.moonlight);
        }

        updateSingleWeatherLighting(
            this.scene ?? null,
            this.sunLight,
            this.moonLight,
            // Always supplied by the animation controller; the lighting call dereferences it.
            /** @type {THREE.AmbientLight} */ (this.ambientLight),
            this.sky,
            snap,
            astro
        );

        // Forecast vignettes scrub a specific day/hour, so the sky has to follow
        // that instant rather than the clock's simulation time.
        this.weatherEffects?.setSkyObserver?.({
            date: repTime,
            latitude: this.lat,
            longitude: this.lon,
            cloudCover: snap.cloudCover
        });

        this.weatherEffects?.updateVignette?.(
            snap,
            delta * this.preset.particleDeltaScale,
            this.ambientLight?.color || null,
            this.sunLight?.position || null,
            this.moonLight?.position || null,
            this.sunLight?.color || null,
            this.moonLight?.color || null
        );

        this.sundial?.update?.(repTime, astro);
        return snap;
    }

    getSnapshot() {
        return this.snapshot;
    }

    dispose() {
        this.setEnabled(false);
        for (const object of this._ownedObjects) {
            this.scene?.remove(object);
            object.traverse?.((child) => {
                const mesh = /** @type {THREE.Mesh} */ (child); // only meshes carry geometry/material; others no-op via ?.
                mesh.geometry?.dispose?.();
                const material = mesh.material;
                if (Array.isArray(material)) {
                    material.forEach((m) => m?.dispose?.());
                } else {
                    material?.dispose?.();
                }
            });
        }
        this._ownedObjects = [];
    }

    _createGround() {
        const group = new THREE.Group();

        const ground = new THREE.Mesh(
            new THREE.CircleGeometry(this.preset.groundRadius, 96),
            new THREE.MeshStandardMaterial({
                color: 0x314532,
                roughness: 0.92,
                metalness: 0.02
            })
        );
        ground.rotation.x = -Math.PI / 2;
        ground.position.y = -0.18;
        ground.receiveShadow = true;
        group.add(ground);

        const horizon = new THREE.Mesh(
            new THREE.RingGeometry(this.preset.groundRadius * 0.78, this.preset.horizonRadius, 96),
            new THREE.MeshBasicMaterial({
                color: 0x203321,
                transparent: true,
                opacity: 0.32,
                depthWrite: false,
                side: THREE.DoubleSide
            })
        );
        horizon.rotation.x = -Math.PI / 2;
        horizon.position.y = -0.16;
        group.add(horizon);

        return group;
    }
}

export default DailyScene;
