import * as THREE from 'three';
import { getMeteorActivity } from '../sky/meteorShowers.js';

/**
 * Meteor streaks: a fixed pool of `LineSegments` (one segment per slot, no
 * allocation per meteor) in the star field's equatorial frame, so each streak
 * runs straight away from its shower's radiant and the sky's one rotation
 * carries it. The rate comes from `sky/meteorShowers.js` (ZHR × radiant
 * altitude × limiting magnitude × cloud), so daylight and overcast spawn
 * nothing. Reduced motion turns streaks off. Under `?test=1` (or with a seed)
 * the generator is seeded and time advances in fixed steps, so a run is
 * deterministic.
 */

export const METEOR_SYSTEM_CONFIG = {
    poolSize: 32,
    /** The scene shows a slice of the sky at a glance; real rates are scaled up so a peak is felt. */
    visualRateBoost: 4,
    /** Streak start, angular distance from the radiant (degrees). */
    minRadiantDistanceDeg: 12,
    maxRadiantDistanceDeg: 70,
    /** Angular path length (degrees) at 30 km/s; faster showers draw longer streaks. */
    basePathDeg: 9,
    /** Visible tail as a fraction of the path. */
    tailFraction: 0.45,
    minDurationS: 0.35,
    maxDurationS: 0.9,
    /** Recompute shower activity at most this often (simulated ms). */
    activityIntervalMs: 30000,
    /** Fixed timestep used when deterministic. */
    fixedStepS: 1 / 60,
    /** Drawn just inside the star sphere. */
    radiusFraction: 0.97
};

/**
 * mulberry32 — tiny seeded PRNG.
 * @param {number} seed
 * @returns {() => number}
 */
export function createSeededRandom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** @returns {boolean} */
function isTestMode() {
    try {
        return typeof location !== 'undefined' && new URLSearchParams(location.search).has('test');
    } catch {
        return false;
    }
}

/**
 * @typedef {object} MeteorSlot
 * @property {boolean} active
 * @property {number} age - seconds
 * @property {number} duration - seconds
 * @property {number} startAngle - radians from the radiant
 * @property {number} pathAngle - radians travelled over the whole life
 * @property {THREE.Vector3} radiant - unit, equatorial
 * @property {THREE.Vector3} direction - unit, ⟂ radiant: the great circle's tangent
 * @property {number} brightness
 */

export class MeteorSystem {
    /**
     * @param {THREE.Object3D} parent - The star field's `skyGroup`.
     * @param {{radius: number, seed?: number|null, deterministic?: boolean}} options
     */
    constructor(parent, { radius, seed = null, deterministic } = { radius: 2000 }) {
        this.parent = parent;
        this.radius = radius * METEOR_SYSTEM_CONFIG.radiusFraction;
        const testMode = isTestMode();
        this.deterministic = deterministic ?? (testMode || seed != null);
        this.random = this.deterministic ? createSeededRandom(seed ?? 1) : Math.random;
        this.enabled = true;
        this.reducedMotion = false;
        /** @type {ReturnType<typeof getMeteorActivity>|null} */
        this.activity = null;
        this._activityAt = -Infinity;
        this._lastNow = 0;
        this.spawned = 0;

        const n = METEOR_SYSTEM_CONFIG.poolSize;
        /** @type {MeteorSlot[]} */
        this.slots = Array.from({ length: n }, () => ({
            active: false,
            age: 0,
            duration: 1,
            startAngle: 0,
            pathAngle: 0,
            radiant: new THREE.Vector3(),
            direction: new THREE.Vector3(),
            brightness: 0
        }));
        this.geometry = new THREE.BufferGeometry();
        this.positions = new Float32Array(n * 6);
        this.colors = new Float32Array(n * 6);
        this.geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
        this.geometry.setAttribute('color', new THREE.BufferAttribute(this.colors, 3));
        this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), radius * 1.01);
        this.material = new THREE.LineBasicMaterial({
            vertexColors: true,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            fog: false
        });
        this.lines = new THREE.LineSegments(this.geometry, this.material);
        this.lines.name = 'MeteorStreaks';
        this.lines.frustumCulled = false;
        this.lines.renderOrder = 1;
        parent.add(this.lines);
        this._sceneRotation = new THREE.Matrix3();
        this._p = new THREE.Vector3();
    }

    /**
     * @param {import('./sky-layers/sky-layer.js').SkyObserverState} observer
     * @param {{bright: number}} fade
     * @param {number} [nowMs] - Real time for the frame step (defaults to performance.now()).
     */
    update(observer, fade, nowMs) {
        const now = nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
        const dt = this.deterministic
            ? METEOR_SYSTEM_CONFIG.fixedStepS
            : Math.min(0.1, Math.max(0, (now - (this._lastNow || now)) / 1000));
        this._lastNow = now;

        const simMs = observer.date.getTime();
        if (Math.abs(simMs - this._activityAt) >= METEOR_SYSTEM_CONFIG.activityIntervalMs) {
            this.activity = getMeteorActivity(observer);
            this._activityAt = simMs;
        }

        const allowed = this.enabled && !this.reducedMotion && fade.bright > 0.02;
        this.lines.visible = allowed;
        if (!allowed) {
            for (const slot of this.slots) slot.active = false;
            return;
        }

        this._sceneRotation.setFromMatrix4(this.parent.matrix);
        const rate = (this.activity?.totalRate ?? 0) * METEOR_SYSTEM_CONFIG.visualRateBoost;
        if (rate > 0 && this.random() < (rate / 3600) * dt) this._spawn();

        for (let i = 0; i < this.slots.length; i++) this._advance(i, dt, fade.bright);
        this.geometry.getAttribute('position').needsUpdate = true;
        this.geometry.getAttribute('color').needsUpdate = true;
    }

    _spawn() {
        const showers = this.activity?.showers ?? [];
        const total = this.activity?.totalRate ?? 0;
        if (!(total > 0)) return;
        let pick = this.random() * total;
        const shower = showers.find((s) => (pick -= s.rate) <= 0) ?? showers[showers.length - 1];
        if (!shower) return;
        const slot = this.slots.find((s) => !s.active);
        if (!slot) return;

        const cfg = METEOR_SYSTEM_CONFIG;
        const cosDec = Math.cos(shower.decRad);
        slot.radiant.set(cosDec * Math.cos(shower.raRad), cosDec * Math.sin(shower.raRad), Math.sin(shower.decRad));
        // Basis ⟂ the radiant, then a random position angle around it.
        const e1 = new THREE.Vector3(0, 0, 1).cross(slot.radiant);
        if (e1.lengthSq() < 1e-8) e1.set(1, 0, 0);
        e1.normalize();
        const e2 = slot.radiant.clone().cross(e1);
        const pa = this.random() * Math.PI * 2;
        slot.direction.copy(e1).multiplyScalar(Math.cos(pa)).addScaledVector(e2, Math.sin(pa));
        slot.startAngle =
            THREE.MathUtils.degToRad(cfg.minRadiantDistanceDeg) +
            this.random() * THREE.MathUtils.degToRad(cfg.maxRadiantDistanceDeg - cfg.minRadiantDistanceDeg);
        slot.pathAngle = THREE.MathUtils.degToRad(
            cfg.basePathDeg * (shower.velocityKms / 30) * (0.6 + 0.8 * this.random())
        );
        slot.duration = cfg.minDurationS + this.random() * (cfg.maxDurationS - cfg.minDurationS);
        slot.brightness = 0.55 + 0.45 * this.random();
        slot.age = 0;

        // Only meteors that start above the horizon.
        this._pointAt(slot, slot.startAngle, this._p).applyMatrix3(this._sceneRotation);
        if (this._p.y <= this.radius * 0.03) return;
        slot.active = true;
        this.spawned += 1;
    }

    /**
     * @param {MeteorSlot} slot
     * @param {number} angle - radians from the radiant
     * @param {THREE.Vector3} target
     */
    _pointAt(slot, angle, target) {
        return target
            .copy(slot.radiant)
            .multiplyScalar(Math.cos(angle))
            .addScaledVector(slot.direction, Math.sin(angle))
            .multiplyScalar(this.radius);
    }

    /**
     * @param {number} i
     * @param {number} dt
     * @param {number} fade
     */
    _advance(i, dt, fade) {
        const slot = this.slots[i];
        const o = i * 6;
        if (slot.active) {
            slot.age += dt;
            if (slot.age >= slot.duration) slot.active = false;
        }
        if (!slot.active) {
            this.positions.fill(0, o, o + 6);
            this.colors.fill(0, o, o + 6);
            return;
        }
        const life = slot.age / slot.duration;
        const head = slot.startAngle + slot.pathAngle * life;
        const tail = Math.max(slot.startAngle, head - slot.pathAngle * METEOR_SYSTEM_CONFIG.tailFraction);
        this._pointAt(slot, head, this._p);
        this.positions[o] = this._p.x;
        this.positions[o + 1] = this._p.y;
        this.positions[o + 2] = this._p.z;
        this._pointAt(slot, tail, this._p);
        this.positions[o + 3] = this._p.x;
        this.positions[o + 4] = this._p.y;
        this.positions[o + 5] = this._p.z;
        // Flare up, burn out; the tail end fades to nothing (additive black).
        const envelope = Math.sin(Math.PI * Math.min(1, life)) * slot.brightness * fade;
        this.colors[o] = envelope;
        this.colors[o + 1] = envelope * 0.97;
        this.colors[o + 2] = envelope * 0.9;
        this.colors.fill(0, o + 3, o + 6);
    }

    /** @returns {number} */
    getActiveCount() {
        return this.slots.reduce((n, s) => n + (s.active ? 1 : 0), 0);
    }

    dispose() {
        this.parent.remove(this.lines);
        this.geometry.dispose();
        this.material.dispose();
    }
}
