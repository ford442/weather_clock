// Aether Architect: Verified
import SunCalc from 'suncalc';
import * as THREE from 'three';
import { CELESTIAL_CONFIG, getMoonlightModel, getSunlightModel } from './celestialLighting.js';
import { getLunarShadow, getSolarObscuration } from './sky/eclipses.js';

export class AstronomyService {
    constructor() {
        this.sunPosition = new THREE.Vector3();
        this.moonPosition = new THREE.Vector3();
        this.moonPhase = 0;
    }

    /**
     * Calculate Sun and Moon positions for a given date and location, along with
     * the physical sunlight/moonlight models (orbital distances, lunar phase
     * curve, atmospheric extinction) that drive the scene's lighting nuance.
     * @param {Date|string|number} date - The date/time to calculate for.
     * @param {number|null} lat - Latitude. Falls back to New York when null/falsy.
     * @param {number|null} lon - Longitude. Falls back to New York when null/falsy.
     * @param {number} distance - Distance from origin for the returned vectors.
     * @returns {AstroSnapshot}
     */
    update(date, lat, lon, distance = 20) {
        // Default to New York if no location
        const latitude = lat || 40.7128;
        const longitude = lon || -74.006;
        // SunCalc only takes Date instances; callers (forecast/timeline scrubbing)
        // routinely pass date strings.
        const when = date instanceof Date ? date : new Date(date);

        // Get Sun position
        const sunPos = SunCalc.getPosition(when, latitude, longitude);
        this.sphericalToCartesian(sunPos.azimuth, sunPos.altitude, distance, this.sunPosition);

        // Get Moon position (SunCalc also reports the current Earth–Moon distance,
        // which drives the super/micromoon brightness swing).
        const moonPos = SunCalc.getMoonPosition(when, latitude, longitude);
        this.sphericalToCartesian(moonPos.azimuth, moonPos.altitude, distance, this.moonPosition);

        // Get Moon Illumination (Phase)
        const moonIllum = SunCalc.getMoonIllumination(when);

        // Get sunrise/sunset times for this date and location
        const sunTimes = SunCalc.getTimes(when, latitude, longitude);

        this.moonPhase = moonIllum.phase;
        const moonDistanceKm = Number.isFinite(moonPos.distance)
            ? moonPos.distance
            : CELESTIAL_CONFIG.moonMeanDistanceKm;

        // Eclipses: the topocentric obscuration (solar) and the Earth's shadow on
        // the Moon (lunar) feed the same light models, so the scene really dims.
        const solarEclipse = getSolarObscuration(when, latitude, longitude);
        const lunarEclipse = getLunarShadow(when);

        return {
            latitude,
            longitude,
            sunPosition: this.sunPosition,
            moonPosition: this.moonPosition,
            moonIllumination: moonIllum,
            sunrise: sunTimes.sunrise,
            sunset: sunTimes.sunset,
            sunAltitude: sunPos.altitude,
            moonAltitude: moonPos.altitude,
            moonDistanceKm,
            sunlight: getSunlightModel(when, sunPos.altitude, solarEclipse.obscuration),
            moonlight: getMoonlightModel(moonIllum, {
                altitudeRad: moonPos.altitude,
                distanceKm: moonDistanceKm,
                umbralFraction: lunarEclipse.umbralFraction,
                penumbralFraction: lunarEclipse.penumbralFraction
            }),
            eclipse: { solar: solarEclipse, lunar: lunarEclipse }
        };
    }

    /**
     * Calculate positions for an arbitrary date without exposing mutable service vectors.
     * Useful for forecast vignettes, thumbnails, and tests that need stable snapshots.
     * @param {Date|string|number} date
     * @param {number|null} lat
     * @param {number|null} lon
     * @param {number} [distance]
     * @returns {AstroSnapshot}
     */
    getPositionsForDate(date, lat, lon, distance = 20) {
        const data = this.update(date, lat, lon, distance);
        return {
            ...data,
            sunPosition: data.sunPosition.clone(),
            moonPosition: data.moonPosition.clone(),
            moonIllumination: { ...data.moonIllumination },
            sunlight: { ...data.sunlight },
            moonlight: { ...data.moonlight },
            eclipse: data.eclipse ? { solar: { ...data.eclipse.solar }, lunar: { ...data.eclipse.lunar } } : undefined
        };
    }

    /**
     * Return local solar noon for a date/location, falling back to civil noon
     * when SunCalc cannot provide a valid value for extreme locations/seasons.
     * @param {Date|number|string} date
     * @param {number} [lat]
     * @param {number} [lon]
     * @returns {Date}
     */
    getSolarNoon(date, lat, lon) {
        const latitude = lat || 40.7128;
        const longitude = lon || -74.006;
        const base = date instanceof Date ? date : new Date(date);
        const times = SunCalc.getTimes(base, latitude, longitude);
        if (times.solarNoon instanceof Date && Number.isFinite(times.solarNoon.getTime())) {
            return times.solarNoon;
        }

        const fallback = new Date(base);
        fallback.setHours(12, 0, 0, 0);
        return fallback;
    }

    /**
     * Build a Date on the same local day at a decimal hour, e.g. 18.5 = 18:30.
     * @param {Date|number|string} date
     * @param {number} [hour]
     * @returns {Date}
     */
    getDateAtHour(date, hour = 12) {
        const base = date instanceof Date ? new Date(date) : new Date(date);
        const clampedHour = Math.max(0, Math.min(23.99, Number(hour) || 0));
        base.setHours(Math.floor(clampedHour), Math.floor((clampedHour % 1) * 60), 0, 0);
        return base;
    }

    /**
     * Convenience wrapper for future-day forecast scrubbing.
     * @param {Date|number|string} date
     * @param {number} hour
     * @param {number} lat
     * @param {number} lon
     * @param {number} [distance]
     */
    getPositionsForDateAtHour(date, hour, lat, lon, distance = 20) {
        return this.getPositionsForDate(this.getDateAtHour(date, hour), lat, lon, distance);
    }

    /**
     * Convert SunCalc spherical coordinates to Three.js Cartesian.
     * Mapping assumptions:
     * Y = Up
     * Z+ = North (12 o'clock on sundial)
     * X+ = East
     *
     * SunCalc Azimuth: 0 = South, increases Westward (Clockwise from South if looking down? No, standard azimuth is usually from North, but SunCalc says "radians from South to West").
     * SunCalc Azimuth: 0 = South, PI/2 = West, PI = North, -PI/2 = East.
     *
     * Target:
     * South (Az=0) -> Z-
     * West (Az=PI/2) -> X-
     * North (Az=PI) -> Z+
     * East (Az=-PI/2) -> X+
     * @param {number} azimuth
     * @param {number} altitude
     * @param {number} radius
     * @param {THREE.Vector3} targetVector
     */
    sphericalToCartesian(azimuth, altitude, radius, targetVector) {
        // We need to invert the Z axis because Azimuth 0 (South) maps to Z-
        // And check X axis.

        // Z = -radius * cos(azimuth) * cos(altitude)
        // If az=0, cos(0)=1 -> Z = -radius (South). Correct.
        // If az=PI, cos(PI)=-1 -> Z = radius (North). Correct.

        // X = -radius * sin(azimuth) * cos(altitude)
        // If az=PI/2 (West), sin=1 -> X = -radius (West). Correct.
        // If az=-PI/2 (East), sin=-1 -> X = radius (East). Correct.

        const x = -radius * Math.sin(azimuth) * Math.cos(altitude);
        const y = radius * Math.sin(altitude);
        const z = -radius * Math.cos(azimuth) * Math.cos(altitude);

        targetVector.set(x, y, z);
    }
}
