import * as THREE from 'three';

/**
 * The scene half of the eclipses (`sky/eclipses.js` is the math): during a
 * solar eclipse the moon disk is laid over the sun at the topocentric
 * separation, scaled to the scene's oversized moon, and a corona sprite fades
 * in only near totality. The lunar half lives in the moon shader
 * (`moonPhase.js`); {@link getLunarShadowFrame} hands it the shadow's
 * direction across the disk.
 */

export const ECLIPSE_VISUAL_CONFIG = {
    /** Moon mesh radius / its orbit radius in the scene (see moonPhase.js#createMoon, astronomy distance 20). */
    moonMeshRadius: 0.4,
    sceneOrbitRadius: 20,
    /** Corona appears above this magnitude (fraction of the solar diameter covered). */
    coronaStartMagnitude: 0.985,
    /** Corona diameter in moon-mesh radii. */
    coronaSizeMoonRadii: 7,
    /** Distance behind the moon the corona sprite sits at, scene units. */
    coronaDistance: 22
};

const _tmp = new THREE.Vector3();
const _axis = new THREE.Vector3();

/**
 * Place the scene moon over the scene sun so the overlap you see is the
 * overlap the observer has. SunCalc's moon carries no topocentric parallax
 * (up to ~1°), so during an eclipse its direction is rebuilt from the sun's,
 * offset toward SunCalc's moon by the real separation × (mesh angular radius /
 * real lunar angular radius).
 * @param {THREE.Vector3} moonPosition - Mutated in place.
 * @param {THREE.Vector3} sunPosition
 * @param {import('../sky/eclipses.js').SolarObscuration|null|undefined} solar
 * @returns {boolean} Whether the moon was moved.
 */
export function alignMoonForSolarEclipse(moonPosition, sunPosition, solar) {
    if (!solar || !(solar.magnitude > 0) || !(solar.moonRadiusDeg > 0)) return false;
    const radius = moonPosition.length() || ECLIPSE_VISUAL_CONFIG.sceneOrbitRadius;
    const meshAngularRadius = Math.asin(ECLIPSE_VISUAL_CONFIG.moonMeshRadius / radius);
    const scale = meshAngularRadius / ((solar.moonRadiusDeg * Math.PI) / 180);
    const offset = ((solar.separationDeg * Math.PI) / 180) * scale;

    const sunDir = _tmp.copy(sunPosition).normalize();
    _axis.copy(sunDir).cross(moonPosition);
    if (_axis.lengthSq() < 1e-12) _axis.set(0, 1, 0).cross(sunDir);
    _axis.normalize();
    moonPosition.copy(sunDir).applyAxisAngle(_axis, offset).multiplyScalar(radius);
    return true;
}

/**
 * Where the Earth's shadow sits relative to the moon disk, in the scene frame.
 * @param {THREE.Vector3} moonPosition
 * @param {THREE.Vector3} sunPosition
 * @param {import('../sky/eclipses.js').LunarShadowState|null|undefined} lunar
 * @param {THREE.Vector3} targetDir - Receives the unit tangent from the moon's centre toward the shadow axis.
 * @returns {boolean} Whether any shadow touches the disk.
 */
export function getLunarShadowFrame(moonPosition, sunPosition, lunar, targetDir) {
    if (!lunar || !(lunar.penumbralFraction > 0)) return false;
    const moonDir = _tmp.copy(moonPosition).normalize();
    targetDir.copy(sunPosition).normalize().negate();
    targetDir.addScaledVector(moonDir, -targetDir.dot(moonDir));
    if (targetDir.lengthSq() < 1e-10) targetDir.set(0, 1, 0).addScaledVector(moonDir, -moonDir.y);
    targetDir.normalize();
    return true;
}

/** Radial corona texture: a bright inner ring falling off in streamers. */
function createCoronaTexture() {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    const c = size / 2;
    const gradient = ctx.createRadialGradient(c, c, size * 0.13, c, c, c);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.12, 'rgba(235,240,255,0.75)');
    gradient.addColorStop(0.35, 'rgba(200,215,255,0.25)');
    gradient.addColorStop(1, 'rgba(180,200,255,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
    // A few faint streamers so it reads as corona, not as a lens flare.
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = 'rgba(220,230,255,0.08)';
    for (let i = 0; i < 14; i++) {
        const angle = (i / 14) * Math.PI * 2 + (i % 3) * 0.2;
        const len = c * (0.6 + (0.35 * ((i * 7) % 5)) / 4);
        ctx.lineWidth = 3 + (i % 4);
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(angle) * c * 0.2, c + Math.sin(angle) * c * 0.2);
        ctx.lineTo(c + Math.cos(angle) * len, c + Math.sin(angle) * len);
        ctx.stroke();
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
}

/** The solar corona, shown only near totality, behind the moon disk. */
export class EclipseCorona {
    /** @param {THREE.Object3D} parent */
    constructor(parent) {
        this.parent = parent;
        /** @type {THREE.Sprite|null} */
        this.sprite = null;
        this.opacity = 0;
    }

    _ensure() {
        if (this.sprite || typeof document === 'undefined') return this.sprite;
        const material = new THREE.SpriteMaterial({
            map: createCoronaTexture(),
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            fog: false,
            opacity: 0
        });
        this.sprite = new THREE.Sprite(material);
        this.sprite.name = 'EclipseCorona';
        this.sprite.renderOrder = -1;
        const d = ECLIPSE_VISUAL_CONFIG.coronaDistance;
        const size =
            (ECLIPSE_VISUAL_CONFIG.moonMeshRadius * ECLIPSE_VISUAL_CONFIG.coronaSizeMoonRadii * d) /
            ECLIPSE_VISUAL_CONFIG.sceneOrbitRadius;
        this.sprite.scale.setScalar(size);
        this.parent.add(this.sprite);
        return this.sprite;
    }

    /**
     * @param {THREE.Vector3} sunPosition
     * @param {import('../sky/eclipses.js').SolarObscuration|null|undefined} solar
     */
    update(sunPosition, solar) {
        const start = ECLIPSE_VISUAL_CONFIG.coronaStartMagnitude;
        const magnitude = solar?.magnitude ?? 0;
        // Only a total eclipse (Moon's disk larger than the Sun's) reveals it.
        const total = solar ? solar.moonRadiusDeg >= solar.sunRadiusDeg : false;
        const target = total && sunPosition.y > 0 ? THREE.MathUtils.clamp((magnitude - start) / (1 - start), 0, 1) : 0;
        this.opacity = target;
        if (target <= 0 && !this.sprite) return;
        const sprite = this._ensure();
        if (!sprite) return;
        sprite.visible = target > 0;
        /** @type {THREE.SpriteMaterial} */ (sprite.material).opacity = target * target;
        sprite.position.copy(sunPosition).normalize().multiplyScalar(ECLIPSE_VISUAL_CONFIG.coronaDistance);
    }

    dispose() {
        if (!this.sprite) return;
        this.parent.remove(this.sprite);
        const material = /** @type {THREE.SpriteMaterial} */ (this.sprite.material);
        material.map?.dispose();
        material.dispose();
        this.sprite = null;
    }
}
