import * as THREE from 'three';
import { createStarFieldMaterial, loadStarFieldNodeModules } from '../webgpu/materials/StarFieldMaterial.js';
import { createSizedSprites } from './sky-layers/star-batch.js';
import { SCENE_LAYOUT } from '../scene-layout.js';
import { SATELLITE_SAMPLE_CONFIG } from '../sky/satellite-sample-config.js';

/** @typedef {import('../sky/ephemeris-satellites.js').SatelliteSample} SatelliteSample */

/**
 * Same key as the ephemeris's, kept local so this file never imports SGP4.
 * @param {{latitude: number, longitude: number}} observer
 * @returns {string}
 */
function satelliteObserverKeyOf(observer) {
    return `${observer.latitude.toFixed(4)},${observer.longitude.toFixed(4)}`;
}

export const SATELLITE_LAYER_CONFIG = Object.freeze({
    ...SATELLITE_SAMPLE_CONFIG,
    /**
     * Re-solve at most this often in *simulated* time. The ISS crosses the sky
     * at up to ~1°/s overhead, so a quarter second keeps it smooth at 1:1 while
     * a time-warp frame (≈24 simulated s) always re-solves.
     */
    recomputeMs: 250,
    /**
     * Worker path: ask for the next sample this far ahead in *wall* time, scaled
     * by how fast simulated time is running, so a reply lands before the
     * clock reaches it and the points glide between samples.
     */
    leadWallMs: 200,
    /** Never sample further apart than this, in simulated time. */
    maxStepMs: 10 * 60 * 1000,
    /** Peak trail brightness, on top of the sky's twilight fade. */
    trailOpacity: 0.5,
    /**
     * WebGPU only: `Line` is 1 px there, so the ISS trail is drawn as a ribbon
     * of overlapping sized beads in the same instanced sprite pass as the
     * satellites. Beads per trail segment, and the head bead's size (in the
     * star field's point-size units) before it tapers with the fade.
     */
    ribbonBeadsPerSegment: 4,
    ribbonHeadSize: 3.2
});

/** Instance slots the WebGPU ribbon needs beyond the satellites themselves. */
const RIBBON_CAPACITY = (SATELLITE_SAMPLE_CONFIG.trailSamples - 1) * SATELLITE_LAYER_CONFIG.ribbonBeadsPerSegment + 1;

/**
 * The optional satellite layer: naked-eye satellites as steady moving points on
 * the star sphere, brightest first, with a short fading trail behind the ISS.
 *
 * Like the zodiac overlay it parents into the star field's `skyGroup`, so the
 * single latitude + sidereal-time rotation carries it, and it fades with the
 * same twilight × cloud factor as the bright stars. Each satellite's RA/Dec is
 * topocentric, so where it lands among the stars is where the observer would
 * actually see it.
 *
 * Everything is driven by the simulation instant handed to {@link setDate}, so
 * time-warp, `setDebugTime`, photos, and time-lapse all see the same ephemeris.
 */
export class SatelliteLayer {
    /**
     * @param {THREE.Object3D} parent - The star field's sky group (equatorial frame).
     * @param {{
     *   radius?: number,
     *   engine: import('../sky/ephemeris-client.js').SatelliteEngine,
     *   reducedMotion?: boolean
     * }} options
     */
    constructor(parent, options) {
        this.parent = parent;
        this.radius = options.radius ?? SCENE_LAYOUT.orbital.radius;
        this.reducedMotion = !!options.reducedMotion;
        this.visible = false;

        /** @type {import('../sky/ephemeris-client.js').SatelliteEngine} */
        this.engine = options.engine;
        /** @type {import('../sky/ephemeris-satellites.js').SatelliteCatalogSummary} */
        this.catalog = this.engine.summary();
        /** @type {import('../sky/satellites.js').SatellitePosition[]} */
        this._positions = [];
        this._date = Number.NaN;
        this._solvedAt = Number.NaN;
        this._observerKey = '';
        /** @type {import('../sky/satellites.js').SatelliteObserver} */
        this._observer = { latitude: 0, longitude: 0 };
        this._trailVertices = 0;
        /** Satellites written this frame (instances [0, drawn)). */
        this._drawn = 0;
        /** WebGPU ribbon beads written after them (instances [drawn, drawn + beads)). */
        this._ribbonBeads = 0;
        /** True once the points are WebGPU sized sprites. */
        this._sprites = false;
        /** @type {import('../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules|null} */
        this._nodeModules = null;

        // Worker path: the two samples bracketing the clock, and pacing.
        /** @type {SatelliteSample|null} */
        this._a = null;
        /** @type {SatelliteSample|null} */
        this._b = null;
        this._inFlight = false;
        this._generation = 0;
        this._lastWallMs = Number.NaN;
        this._lastSimMs = Number.NaN;
        this._simRate = 1;

        this.group = new THREE.Group();
        this.group.renderOrder = -1;
        this.group.visible = false;
        this.parent.add(this.group);

        const built = this._buildPoints(null);
        /** CPU-side instance data; the drawable reads it on either backend. */
        this.geometry = built.geometry;
        /** @type {THREE.Material} */
        this.material = built.material;
        /** @type {THREE.Points|THREE.Sprite} */
        this.points = built.points;
        const trail = this._buildTrail();
        this.trailMaterial = trail.material;
        this.trail = trail.line;
    }

    // ── Geometry construction ────────────────────────────────────────────────

    /**
     * Allocate the point buffers and mount their drawable. The caller adopts the result.
     * @param {THREE.Material|null} previousMaterial - The WebGL material to reuse across a regrow.
     * @returns {{geometry: THREE.BufferGeometry, material: THREE.Material, points: THREE.Points|THREE.Sprite}}
     */
    _buildPoints(previousMaterial) {
        const capacity = Math.max(1, this.catalog.tracked) + RIBBON_CAPACITY;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3));
        geometry.setAttribute('size', new THREE.BufferAttribute(new Float32Array(capacity), 1));
        geometry.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array(capacity * 3), 3));
        geometry.setDrawRange(0, 0);

        const modules = this._nodeModules;
        if (modules) {
            // Regrown after WebGPU init: straight to sprites.
            previousMaterial?.dispose();
            const sprites = createSizedSprites(geometry, modules, this.radius, { twinkle: false });
            this.group.add(sprites.drawable);
            return { geometry, material: sprites.material, points: sprites.drawable };
        }
        const material = previousMaterial ?? createStarFieldMaterial({ twinkle: false });
        const uniforms = /** @type {any} */ (material).uniforms;
        if (uniforms?.uHorizonRadius) uniforms.uHorizonRadius.value = this.radius;
        const points = new THREE.Points(geometry, material);
        points.renderOrder = -1;
        points.frustumCulled = false;
        this.group.add(points);
        return { geometry, material, points };
    }

    /** Publish the instance count (satellites + ribbon beads) to the drawable. */
    _syncCount() {
        const count = this._drawn + this._ribbonBeads;
        this.geometry.setDrawRange(0, count);
        if (this._sprites) /** @type {THREE.Sprite} */ (this.points).count = count;
    }

    /** @returns {{material: THREE.LineBasicMaterial, line: THREE.Line}} */
    _buildTrail() {
        const count = SATELLITE_LAYER_CONFIG.trailSamples;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
        geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
        geometry.setDrawRange(0, 0);
        // Additive, with the fade carried in the vertex colour: a tail that
        // dims to black adds nothing, on either backend, without needing
        // per-vertex alpha.
        const material = new THREE.LineBasicMaterial({
            vertexColors: true,
            transparent: true,
            opacity: 0,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            fog: false
        });
        const line = new THREE.Line(geometry, material);
        line.renderOrder = -1;
        line.frustumCulled = false;
        line.visible = false;
        this.group.add(line);
        return { material, line };
    }

    /**
     * Write a uniform through whichever block the active backend exposes.
     * @param {'uOpacity'|'uHorizonRadius'} name
     * @param {number} value
     */
    _setUniform(name, value) {
        const material = /** @type {any} */ (this.material);
        const uniforms = material.uniforms || material.userData?.starUniforms;
        if (uniforms?.[name]) uniforms[name].value = value;
    }

    // ── Data ─────────────────────────────────────────────────────────────────

    /**
     * The engine's catalog changed (e.g. live elements replaced the
     * snapshot). Regrows the point buffer if needed and forces a re-solve.
     */
    catalogChanged() {
        this.catalog = this.engine.summary();
        const capacity = this.geometry.getAttribute('size').count - RIBBON_CAPACITY;
        if (this.catalog.tracked > capacity) {
            this.group.remove(this.points);
            this.geometry.dispose();
            const built = this._buildPoints(this.material);
            this.geometry = built.geometry;
            this.material = built.material;
            this.points = built.points;
            if (this._nodeModules) this._syncCount();
        }
        this._resetSamples();
        if (Number.isFinite(this._date)) this.setDate(this._date, this._observer);
    }

    /** @param {boolean} reducedMotion */
    setReducedMotion(reducedMotion) {
        this.reducedMotion = !!reducedMotion;
        if (this.reducedMotion) this.trail.visible = false;
        // Re-solve so the trail is rebuilt (or dropped) for the new setting.
        this._resetSamples();
    }

    _resetSamples() {
        this._solvedAt = Number.NaN;
        this._a = null;
        this._b = null;
        this._generation++;
        this._inFlight = false;
    }

    /**
     * @param {number} when
     * @returns {import('../sky/ephemeris-satellites.js').SatelliteSampleRequest}
     */
    _request(when) {
        return { when, observer: { ...this._observer }, radius: this.radius, trail: !this.reducedMotion };
    }

    /**
     * Point the layer at an instant and an observer. Cheap to call every frame.
     *
     * Inline engine: solves exactly, at most every `recomputeMs` of simulated
     * time. Worker engine: keeps the two samples around the clock, draws the
     * interpolation between them, and asks for the next one ahead of time.
     * @param {Date|number} date
     * @param {import('../sky/satellites.js').SatelliteObserver} observer
     */
    setDate(date, observer) {
        const when = date instanceof Date ? date.getTime() : Number(date);
        if (!Number.isFinite(when)) return;
        this._date = when;
        this._observer = { latitude: observer.latitude, longitude: observer.longitude, heightKm: observer.heightKm };
        const observerKey = satelliteObserverKeyOf(observer);
        if (observerKey !== this._observerKey) {
            this._observerKey = observerKey;
            this._resetSamples();
        }

        if (this.engine.inline) {
            if (
                Number.isFinite(this._solvedAt) &&
                Math.abs(when - this._solvedAt) < SATELLITE_LAYER_CONFIG.recomputeMs
            ) {
                return;
            }
            this._solvedAt = when;
            this._apply(/** @type {SatelliteSample} */ (this.engine.solve(this._request(when))));
            return;
        }
        this._advance(when);
    }

    /**
     * Solve exactly at an instant and draw that, with no interpolation. Photo
     * and time-lapse capture await this so every frame is the same ephemeris
     * whichever thread computed it.
     * @param {Date|number} date
     * @param {import('../sky/satellites.js').SatelliteObserver} [observer]
     * @returns {Promise<void>}
     */
    async syncTo(date, observer = this._observer) {
        const when = date instanceof Date ? date.getTime() : Number(date);
        if (!Number.isFinite(when)) return;
        this._date = when;
        this._observer = { latitude: observer.latitude, longitude: observer.longitude, heightKm: observer.heightKm };
        this._observerKey = satelliteObserverKeyOf(observer);
        this._resetSamples();
        const generation = this._generation;
        const sample = await this.engine.solve(this._request(when));
        if (generation !== this._generation) return;
        this._solvedAt = when;
        this._a = sample;
        this._b = sample;
        this._apply(sample);
    }

    /** @param {number} when */
    _advance(when) {
        // How fast is simulated time running? Drives how far ahead to sample.
        const wall = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (Number.isFinite(this._lastWallMs) && wall > this._lastWallMs) {
            const rate = Math.abs(when - this._lastSimMs) / (wall - this._lastWallMs);
            this._simRate = this._simRate * 0.8 + rate * 0.2;
        }
        this._lastWallMs = wall;
        this._lastSimMs = when;
        const { recomputeMs, leadWallMs, maxStepMs } = SATELLITE_LAYER_CONFIG;
        const step = Math.min(maxStepMs, Math.max(recomputeMs, this._simRate * leadWallMs));

        const a = this._a;
        const b = this._b;
        // A jump (setDebugTime, a scrub, time running backwards) drops the pair.
        if (a && b && (when < a.when - step || when > b.when + 4 * step)) this._resetSamples();

        if (!this._inFlight) {
            if (!this._b) this._fetch(when, true);
            else if (this._b.when < when + step) this._fetch(Math.max(this._b.when, when) + step, false);
        }
        this._draw(when);
    }

    /**
     * @param {number} when
     * @param {boolean} first
     */
    _fetch(when, first) {
        this._inFlight = true;
        const generation = this._generation;
        Promise.resolve(this.engine.solve(this._request(when)))
            .then((sample) => {
                if (generation !== this._generation) return;
                this._inFlight = false;
                if (sample.catalogVersion !== this.catalog.catalogVersion) {
                    this.catalogChanged();
                    return;
                }
                if (first || !this._b) {
                    this._a = sample;
                    this._b = sample;
                } else if (sample.when > this._b.when) {
                    this._a = this._b;
                    this._b = sample;
                }
                if (Number.isFinite(this._date)) this._draw(this._date);
            })
            .catch((error) => {
                if (generation === this._generation) this._inFlight = false;
                console.warn('Satellite ephemeris request failed:', error);
            });
    }

    /**
     * Draw the clock's place between the two samples.
     * @param {number} when
     */
    _draw(when) {
        const a = this._a;
        const b = this._b;
        if (!a || !b) return;
        if (a === b || b.when <= a.when) {
            this._apply(when >= b.when ? b : a);
            return;
        }
        const t = Math.max(0, Math.min(1, (when - a.when) / (b.when - a.when)));
        this._applyBlend(a, b, t);
    }

    /** @param {SatelliteSample} sample */
    _apply(sample) {
        this._applyBlend(sample, sample, 0);
    }

    /**
     * Pack the drawable slots of `a`→`b` at `t` into the point buffers. A slot
     * drawable in only one sample snaps to whichever is nearer in time.
     * Positions are lerped then pushed back onto the sphere.
     * @param {SatelliteSample} a
     * @param {SatelliteSample} b
     * @param {number} t
     */
    _applyBlend(a, b, t) {
        const geometry = this.geometry;
        const positions = /** @type {THREE.BufferAttribute} */ (geometry.getAttribute('position'));
        const sizes = /** @type {THREE.BufferAttribute} */ (geometry.getAttribute('size'));
        const colors = /** @type {THREE.BufferAttribute} */ (geometry.getAttribute('aColor'));
        const outXyz = /** @type {Float32Array} */ (positions.array);
        const outSize = /** @type {Float32Array} */ (sizes.array);
        const outColor = /** @type {Float32Array} */ (colors.array);
        const capacity = sizes.count - RIBBON_CAPACITY;
        const n = Math.min(a.tracked, b.tracked);
        const radius = this.radius;
        let drawn = 0;

        for (let i = 0; i < n && drawn < capacity; i++) {
            const inA = a.drawable[i] === 1;
            const inB = b.drawable[i] === 1;
            if (!inA && !inB) continue;
            const o = drawn * 3;
            const i3 = i * 3;
            if (inA && inB) {
                const x = a.xyz[i3] + (b.xyz[i3] - a.xyz[i3]) * t;
                const y = a.xyz[i3 + 1] + (b.xyz[i3 + 1] - a.xyz[i3 + 1]) * t;
                const z = a.xyz[i3 + 2] + (b.xyz[i3 + 2] - a.xyz[i3 + 2]) * t;
                const scale = radius / (Math.hypot(x, y, z) || 1);
                outXyz[o] = x * scale;
                outXyz[o + 1] = y * scale;
                outXyz[o + 2] = z * scale;
                outSize[drawn] = a.size[i] + (b.size[i] - a.size[i]) * t;
                for (let c = 0; c < 3; c++) outColor[o + c] = a.color[i3 + c] + (b.color[i3 + c] - a.color[i3 + c]) * t;
            } else {
                const src = inA && (t < 0.5 || !inB) ? a : b;
                if ((src === a && t >= 0.5) || (src === b && t < 0.5)) continue;
                outXyz[o] = src.xyz[i3];
                outXyz[o + 1] = src.xyz[i3 + 1];
                outXyz[o + 2] = src.xyz[i3 + 2];
                outSize[drawn] = src.size[i];
                outColor[o] = src.color[i3];
                outColor[o + 1] = src.color[i3 + 1];
                outColor[o + 2] = src.color[i3 + 2];
            }
            drawn++;
        }
        this._drawn = drawn;
        this._syncCount();
        positions.needsUpdate = true;
        sizes.needsUpdate = true;
        colors.needsUpdate = true;
        this._positions = t < 0.5 ? a.positions : b.positions;
        this._applyTrail(a, b, t);
    }

    /**
     * @param {SatelliteSample} a
     * @param {SatelliteSample} b
     * @param {number} t
     */
    _applyTrail(a, b, t) {
        const count = this.reducedMotion ? 0 : Math.min(a.trailCount, b.trailCount);
        const nearer = t < 0.5 ? a : b;
        if (count === 0 && (this.reducedMotion || nearer.trailCount === 0)) {
            this._trailVertices = 0;
            this.trail.geometry.setDrawRange(0, 0);
            this._writeRibbon();
            return;
        }
        const positions = /** @type {THREE.BufferAttribute} */ (this.trail.geometry.getAttribute('position'));
        const colors = /** @type {THREE.BufferAttribute} */ (this.trail.geometry.getAttribute('color'));
        const outXyz = /** @type {Float32Array} */ (positions.array);
        const outColor = /** @type {Float32Array} */ (colors.array);
        const vertices = count > 0 ? count : nearer.trailCount;
        for (let k = 0; k < vertices * 3; k++) {
            outXyz[k] = count > 0 ? a.trailXyz[k] + (b.trailXyz[k] - a.trailXyz[k]) * t : nearer.trailXyz[k];
            outColor[k] = count > 0 ? a.trailColor[k] + (b.trailColor[k] - a.trailColor[k]) * t : nearer.trailColor[k];
        }
        this._trailVertices = vertices;
        this.trail.geometry.setDrawRange(0, vertices);
        positions.needsUpdate = true;
        colors.needsUpdate = true;
        this._writeRibbon();
    }

    /**
     * WebGPU: lay the ISS trail into the sprite batch as a tapered ribbon of
     * overlapping beads, right after the satellites, so it draws in the same
     * instanced pass. Brightness and width follow the trail's own fade colour.
     * A no-op on WebGL, where the additive `Line` carries the trail.
     */
    _writeRibbon() {
        const vertices = this._sprites && !this.reducedMotion ? this._trailVertices : 0;
        this._ribbonBeads = 0;
        if (vertices > 1) {
            const trailXyz = /** @type {Float32Array} */ (this.trail.geometry.getAttribute('position').array);
            const trailColor = /** @type {Float32Array} */ (this.trail.geometry.getAttribute('color').array);
            const outXyz = /** @type {Float32Array} */ (this.geometry.getAttribute('position').array);
            const outSize = /** @type {Float32Array} */ (this.geometry.getAttribute('size').array);
            const outColor = /** @type {Float32Array} */ (this.geometry.getAttribute('aColor').array);
            const { ribbonBeadsPerSegment: per, ribbonHeadSize, trailOpacity } = SATELLITE_LAYER_CONFIG;
            let peak = 1e-6;
            for (let k = 0; k < vertices; k++) {
                peak = Math.max(peak, trailColor[k * 3], trailColor[k * 3 + 1], trailColor[k * 3 + 2]);
            }
            const beads = (vertices - 1) * per + 1;
            for (let j = 0; j < beads; j++) {
                const f = j / per;
                const k = Math.min(vertices - 2, Math.floor(f));
                const u = f - k;
                const o = (this._drawn + j) * 3;
                let level = 0;
                for (let c = 0; c < 3; c++) {
                    const a = trailColor[k * 3 + c];
                    const value = a + (trailColor[(k + 1) * 3 + c] - a) * u;
                    outXyz[o + c] = trailXyz[k * 3 + c] + (trailXyz[(k + 1) * 3 + c] - trailXyz[k * 3 + c]) * u;
                    outColor[o + c] = value * trailOpacity;
                    level = Math.max(level, value / peak);
                }
                outSize[this._drawn + j] = ribbonHeadSize * (0.25 + 0.75 * level);
            }
            this._ribbonBeads = beads;
        }
        this._syncCount();
        for (const name of ['position', 'size', 'aColor']) this.geometry.getAttribute(name).needsUpdate = true;
    }

    // ── Public surface ───────────────────────────────────────────────────────

    /** @param {boolean} visible */
    setVisible(visible) {
        this.visible = !!visible;
        if (!this.visible) this.group.visible = false;
    }

    /**
     * Fade with the sky around it.
     * @param {number} baseOpacity - The star field's current bright-star opacity.
     */
    update(baseOpacity) {
        if (!this.visible || baseOpacity <= 0.02) {
            this.group.visible = false;
            return;
        }
        this.group.visible = true;
        this._setUniform('uOpacity', baseOpacity);
        this._setUniform('uHorizonRadius', this.radius);
        this.points.visible = this._drawn + this._ribbonBeads > 0;
        this.trailMaterial.opacity = baseOpacity * SATELLITE_LAYER_CONFIG.trailOpacity;
        // On WebGPU the ribbon beads in the sprite pass replace the 1-px line.
        this.trail.visible = !this._sprites && !this.reducedMotion && this._trailVertices > 1;
    }

    /**
     * The satellites currently drawn, brightest first, for the debug API.
     * @returns {import('../sky/satellites.js').SatellitePosition[]}
     */
    getPositions() {
        return this._positions.map((satellite) => ({ ...satellite }));
    }

    /**
     * How much is behind the layer and how fresh it is.
     * @returns {{tracked: number, drawn: number, source: 'snapshot'|'live', epochAgeDays: number|null, engine: 'worker'|'inline'}}
     */
    getSummary() {
        const age =
            Number.isFinite(this._date) && Number.isFinite(this.catalog.newestEpochMs)
                ? (this._date - this.catalog.newestEpochMs) / 86400000
                : null;
        return {
            tracked: this.catalog.tracked,
            drawn: this._drawn,
            source: this.catalog.source,
            epochAgeDays: age,
            engine: this.engine.inline ? 'inline' : 'worker'
        };
    }

    /**
     * Swap the 1-px `Points` for magnitude-sized instanced sprites (#169's
     * path, shared with the catalog stars and planets). The ISS trail moves
     * into the same pass as a bead ribbon.
     * @param {import('../webgpu/materials/StarFieldMaterial.js').StarFieldNodeModules} [modules]
     */
    async initWebGPU(modules) {
        if (this._sprites) return;
        const resolved = modules ?? (await loadStarFieldNodeModules());
        const sprites = createSizedSprites(this.geometry, resolved, this.radius, { twinkle: false });
        sprites.drawable.visible = this.points.visible;
        this.group.remove(this.points);
        this.group.add(sprites.drawable);
        this.material.dispose();
        this.material = /** @type {any} */ (sprites.material);
        this.points = sprites.drawable;
        this._nodeModules = resolved;
        this._sprites = true;
        this._writeRibbon();
    }

    dispose() {
        this.group.remove(this.points);
        this.geometry.dispose();
        this.group.remove(this.trail);
        this.trail.geometry.dispose();
        this.material.dispose();
        this.trailMaterial.dispose();
        this.parent.remove(this.group);
        this.engine.dispose();
    }
}
