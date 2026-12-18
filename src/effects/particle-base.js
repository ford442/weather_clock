import * as THREE from 'three';

/**
 * @param {number} min
 * @param {number} max
 * @param {number} value
 * @returns {number}
 */
export function smoothstep(min, max, value) {
    var x = Math.max(0, Math.min(1, (value - min) / (max - min)));
    return x * x * (3 - 2 * x);
}

/**
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} time
 * @returns {THREE.Vector3}
 */
export function curlNoise(x, y, z, time) {
    const eps = 0.1;
    /**
     * @param {number} a
     * @param {number} b
     * @param {number} c
     */
    const n = (a, b, c) => Math.sin(a * 0.5 + time) * Math.cos(b * 0.3 + time) * Math.sin(c * 0.5);
    const dx = n(x, y + eps, z) - n(x, y - eps, z);
    const dy = n(x - eps, y, z) - n(x + eps, y, z);
    return new THREE.Vector3(dx * 0.5, 0, dy * 0.5);
}

export class ParticleSystemBase {
    /** @param {THREE.Object3D} scene */
    constructor(scene) {
        this.scene = scene;
        this.isActive = true;
        this.targetOpacity = 0.0;
        this.currentOpacity = 0.0;
        this.fadeSpeed = 0.2;
        // Each subclass assigns its own mesh type (Points, LineSegments, Mesh, ...) and reads
        // type-specific members off it, so the shared base cannot name one.
        /** @type {any} */
        this.mesh = null;
    }

    /**
     * @param {number} delta
     * @param {number} target
     * @returns {number}
     */
    updateOpacity(delta, target) {
        this.targetOpacity = target;
        if (this.currentOpacity < this.targetOpacity) {
            this.currentOpacity += delta * this.fadeSpeed;
            if (this.currentOpacity > this.targetOpacity) this.currentOpacity = this.targetOpacity;
        } else if (this.currentOpacity > this.targetOpacity) {
            this.currentOpacity -= delta * this.fadeSpeed;
            if (this.currentOpacity < this.targetOpacity) this.currentOpacity = this.targetOpacity;
        }
        return this.currentOpacity;
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        if (this.mesh) this.mesh.visible = visible;
    }

    dispose() {
        if (this.mesh) {
            this.scene?.remove?.(this.mesh);
            this.mesh.geometry?.dispose?.();
            const material = this.mesh.material;
            if (Array.isArray(material)) {
                material.forEach((m) => m?.dispose?.());
            } else {
                material?.dispose?.();
            }
        }
        this.mesh = null;
    }
}
