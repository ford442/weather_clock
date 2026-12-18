/**
 * ForecastController.js - Manages 10-Day Forecast View (vignettes strip)
 *
 * Responsibilities (incremental):
 * - Load 10 forecast days via TimelineData
 * - Maintain focused day index + representative time
 * - Provide data to ForecastUI
 * - Later: drive vignette state for main scene (with ModeController/animation)
 */

import { TimelineData } from '../timeline/TimelineData.js';

export class ForecastController {
    /**
     * @param {import('three').Scene|null} scene
     * @param {import('three').Camera|null} camera
     * @param {import('three').WebGLRenderer|import('three/webgpu').WebGPURenderer|null} renderer
     * @param {import('../weather.js').WeatherService|null} [weatherService]
     */
    constructor(scene, camera, renderer, weatherService = null) {
        this.scene = scene;
        this.camera = camera;
        this.renderer = renderer;
        this.weatherService = weatherService;

        this.timelineData = new TimelineData();
        /** @type {Array<DailyForecastDay|TimelineDayData>} next 10 days */
        this.days = [];
        this.focusedIndex = 0; // which day is expanded in main view
        this.vignetteHour = 12; // 0-23.99 for scrubber
        this.isPlayingDay = false;
        this.playHoursPerSecond = 0.75;

        /** @type {((index: number, dayData: DailyForecastDay|TimelineDayData, repDate: Date|null) => void)|null} */
        this.onDayFocus = null;
        /** @type {((days: Array<DailyForecastDay|TimelineDayData>) => void)|null} */
        this.onDataLoaded = null;
        /** @type {((hour: number) => void)|null} */
        this.onHourChange = null;

        this.isVisible = false;
        this.isLoading = false;
        /** @type {unknown} Why the last loadData() failed; null after a success. */
        this.loadError = null;
    }

    /**
     * @param {number} lat
     * @param {number} lon
     * @param {DailyForecastDay[]|null} [prefetchedDaily]
     */
    async loadData(lat, lon, prefetchedDaily = null) {
        if (this.isLoading) return;
        this.isLoading = true;
        this.loadError = null;
        try {
            if (prefetchedDaily && prefetchedDaily.length > 0) {
                this.days = prefetchedDaily.slice(0, 10);
            } else if (this.weatherService) {
                this.days = await this.weatherService.getDailyForecast(lat, lon, 10);
            } else {
                this.days = await this.timelineData.getForecastDays(lat, lon, 10);
            }
            if (this.onDataLoaded) this.onDataLoaded(this.days);
            // default focus first (today or soonest forecast)
            if (this.days.length > 0 && this.focusedIndex >= this.days.length) {
                this.focusedIndex = 0;
            }
        } catch (e) {
            console.warn('Forecast data load failed, using empty set', e);
            this.loadError = e;
            this.days = [];
        } finally {
            this.isLoading = false;
        }
        return this.days;
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        this.isVisible = visible;
        // 3D group (if we later add dedicated forecast objects) would live here
    }

    /** @param {number} index */
    focusDay(index) {
        if (!this.days[index]) return;
        this.focusedIndex = index;
        const day = this.days[index];
        // getDailyForecastRepresentativeTime's JSDoc marks lat/lon as required numbers, but its
        // implementation falls back to `this.latitude`/`this.longitude` via `??` when omitted
        // (see weather.js) — cast to satisfy the declared signature without changing this call.
        const noLatLon = /** @type {number} */ (/** @type {unknown} */ (undefined));
        // The service path loads DailyForecastDay rows, the timeline path TimelineDayData rows
        // (see loadData), so the casts below follow whichever branch produced `this.days`.
        const repDate = this.weatherService
            ? this.weatherService.getDailyForecastRepresentativeTime(
                  /** @type {DailyForecastDay} */ (day),
                  noLatLon,
                  noLatLon
              )
            : this.timelineData.getRepresentativeTimeForDay(/** @type {TimelineDayData} */ (day));
        if (this.onDayFocus) {
            this.onDayFocus(index, day, repDate);
        }
    }

    /** Current focused day + a computed vignette Date for the current hour */
    getFocusedVignetteTime(_lat = null, _lon = null) {
        const day = this.days[this.focusedIndex];
        if (!day) return new Date();
        const base = new Date(day.date + 'T00:00:00');
        base.setHours(this.vignetteHour, (this.vignetteHour % 1) * 60, 0, 0);
        return base;
    }

    /** @param {number} hour */
    setVignetteHour(hour) {
        this.vignetteHour = Math.max(0, Math.min(23.99, hour));
        if (this.onHourChange) this.onHourChange(this.vignetteHour);
    }

    toggleDayPlayback(forceState = null) {
        this.isPlayingDay = forceState == null ? !this.isPlayingDay : !!forceState;
        return this.isPlayingDay;
    }

    /** @param {number} delta */
    update(delta) {
        if (!this.isPlayingDay) return;
        const nextHour = this.vignetteHour + delta * this.playHoursPerSecond;
        this.setVignetteHour(nextHour >= 24 ? nextHour % 24 : nextHour);
    }

    dispose() {
        this.days = [];
        this.isPlayingDay = false;
        this.onDayFocus = null;
        this.onDataLoaded = null;
        this.onHourChange = null;
    }
}
