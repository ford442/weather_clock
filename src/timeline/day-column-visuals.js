import { LOG_DEPTH_FRAGMENT, LOG_DEPTH_FRAGMENT_PARS, LOG_DEPTH_VERTEX, LOG_DEPTH_VERTEX_PARS } from '../shaders.js';
// DayColumn.js - 3D Weather Timeline Visualization Component
// Represents a single day as a vertical column with temperature gradient and weather particles

import * as THREE from 'three';
import { getPressureAnomaly } from '../moisture-pressure.js';

// --- Shader Code for Temperature Gradient ---
// Uses z-score to interpolate between cold and hot colors

export const dayColumnVertexShader = `
  uniform float uZScore;
  uniform float uTempMin;
  uniform float uTempMax;
  uniform float uTime;
  
  varying vec2 vUv;
  varying float vHeight;
  varying vec3 vWorldPosition;
  varying float vTempRatio;
  
  ${LOG_DEPTH_VERTEX_PARS}
void main() {
    vUv = uv;
    vHeight = position.y;
    
    // Calculate temperature ratio based on height within column
    // Bottom = tempMin, Top = tempMax
    float normalizedY = (position.y + 2.5) / 5.0; // Assuming height 5, centered at 0
    vTempRatio = clamp(normalizedY, 0.0, 1.0);
    
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    vWorldPosition = worldPosition.xyz;
    
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
${LOG_DEPTH_VERTEX}  }
`;

export const dayColumnFragmentShader = `
  uniform vec3 uColorCold;      // Deep blue for extreme cold
  uniform vec3 uColorCool;      // Cyan for below normal
  uniform vec3 uColorNeutral;   // Green for near normal
  uniform vec3 uColorWarm;      // Yellow for above normal
  uniform vec3 uColorHot;       // Orange/red for extreme heat
  uniform float uZScore;
  uniform float uTime;
  uniform float uGlowIntensity;
  uniform float uWindStrength;  // 0..1 normalized wind speed
  uniform float uHumidity;      // 0..1 muggy-haze contribution (see moisture-pressure.js)

  varying vec2 vUv;
  varying float vHeight;
  varying vec3 vWorldPosition;
  varying float vTempRatio;
  
  // Smooth color interpolation based on z-score
  vec3 getTemperatureColor(float z) {
    // Z-score color mapping:
    // <-2.0: Deep freeze (cold)
    // -2.0 to -1.0: Cold (cool)
    // -1.0 to +1.0: Normal (neutral)
    // +1.0 to +2.0: Warm (warm)
    // >+2.0: Hot (hot)
    
    if (z < -2.0) {
      return uColorCold;
    } else if (z < -1.0) {
      float t = (z + 2.0) / 1.0; // 0 to 1
      return mix(uColorCold, uColorCool, smoothstep(0.0, 1.0, t));
    } else if (z < 0.0) {
      float t = (z + 1.0) / 1.0; // 0 to 1
      return mix(uColorCool, uColorNeutral, smoothstep(0.0, 1.0, t));
    } else if (z < 1.0) {
      float t = z / 1.0; // 0 to 1
      return mix(uColorNeutral, uColorWarm, smoothstep(0.0, 1.0, t));
    } else if (z < 2.0) {
      float t = (z - 1.0) / 1.0; // 0 to 1
      return mix(uColorWarm, uColorHot, smoothstep(0.0, 1.0, t));
    } else {
      return uColorHot;
    }
  }
  
  ${LOG_DEPTH_FRAGMENT_PARS}
void main() {
${LOG_DEPTH_FRAGMENT}
    // Get base temperature color from z-score
    vec3 tempColor = getTemperatureColor(uZScore);

    // Vertical gradient: cooler/darker at base, hotter/brighter at top
    vec3 bottomTint = tempColor * 0.55;
    vec3 topTint = tempColor * 1.45;
    vec3 gradientColor = mix(bottomTint, topTint, smoothstep(0.0, 1.0, vTempRatio));

    // Heat-shimmer bands: rising horizontal stripes, stronger for hot days
    float heat = smoothstep(0.0, 2.0, uZScore);
    float bands = sin((vTempRatio * 18.0) - uTime * 2.0);
    bands = smoothstep(0.6, 1.0, bands) * 0.25 * heat;
    gradientColor += tempColor * bands;

    // Frost crystalline shimmer for cold days
    float cold = smoothstep(0.0, 2.0, -uZScore);
    float frost = sin(vTempRatio * 40.0 + uTime * 1.5) * sin(vUv.x * 50.0);
    frost = smoothstep(0.7, 1.0, frost) * 0.35 * cold;
    gradientColor += vec3(0.8, 0.95, 1.0) * frost;

    // Wind-driven diagonal streaks across the column
    float windStreak = sin((vUv.x * 8.0) + (vTempRatio * 4.0) - uTime * (2.0 + uWindStrength * 6.0));
    windStreak = smoothstep(0.75, 1.0, windStreak) * 0.4 * uWindStrength;
    gradientColor += mix(vec3(0.8, 0.9, 1.0), tempColor, 0.5) * windStreak;

    // Humidity: a slow-drifting muggy haze that washes color definition toward
    // neutral grey — fog/mist reads as desaturation, not a new color.
    float mist = 0.8 + sin(uTime * 0.6 + vTempRatio * 3.0) * 0.2;
    float gray = dot(gradientColor, vec3(0.299, 0.587, 0.114));
    gradientColor = mix(gradientColor, vec3(gray) * 1.05, uHumidity * 0.22 * mist);

    // Slow breathing pulse — stronger for today
    float pulse = 1.0 + sin(uTime * 2.0) * 0.08 * uGlowIntensity;
    gradientColor *= pulse;

    // Rim/fresnel glow for glassy 3D definition
    vec3 viewDir = normalize(cameraPosition - vWorldPosition);
    vec3 normal = normalize(cross(dFdx(vWorldPosition), dFdy(vWorldPosition)));
    float fresnel = pow(1.0 - abs(dot(viewDir, normal)), 2.5);
    gradientColor += tempColor * fresnel * (0.6 + uGlowIntensity * 0.4);
    // Moisture sheen: a soft white rim highlight that grows with humidity.
    gradientColor += vec3(0.85, 0.9, 0.95) * fresnel * uHumidity * 0.3;

    // Top-cap brightening
    float cap = smoothstep(0.85, 1.0, vTempRatio);
    gradientColor += tempColor * cap * 0.4;

    float alpha = 0.85 + fresnel * 0.15;
    gl_FragColor = vec4(gradientColor, alpha);
  }
`;

// --- Temperature Color Constants (Scientifically Calibrated) ---
export const TEMP_COLORS = {
    cold: new THREE.Color(0x1a237e), // Deep blue: Exceptional cold (<-2σ)
    cool: new THREE.Color(0x4fc3f7), // Cyan: Below normal (-2σ to -1σ)
    neutral: new THREE.Color(0x81c784), // Green: Near normal (-1σ to +1σ)
    warm: new THREE.Color(0xfff176), // Yellow: Above normal (+1σ to +2σ)
    hot: new THREE.Color(0xe53935) // Red: Exceptional hot (>+2σ)
};

// --- Weather Code Classification ---
const WEATHER_CONDITIONS = {
    CLEAR: [0, 1],
    CLOUDY: [2, 3, 45, 48],
    RAIN: [51, 53, 55, 61, 63, 65, 80, 81, 82],
    SNOW: [71, 73, 75, 77, 85, 86],
    STORM: [95, 96, 99]
};

/**
 * @param {number} code - WMO weather code
 * @returns {'clear'|'cloudy'|'rain'|'snow'|'storm'}
 */
export function getConditionFromCode(code) {
    if (WEATHER_CONDITIONS.CLEAR.includes(code)) return 'clear';
    if (WEATHER_CONDITIONS.CLOUDY.includes(code)) return 'cloudy';
    if (WEATHER_CONDITIONS.RAIN.includes(code)) return 'rain';
    if (WEATHER_CONDITIONS.SNOW.includes(code)) return 'snow';
    if (WEATHER_CONDITIONS.STORM.includes(code)) return 'storm';
    return 'clear';
}

// --- Mini Particle System for Weather State ---
export class MiniParticleSystem {
    /**
     * @param {'clear'|'cloudy'|'rain'|'snow'|'storm'} condition
     * @param {THREE.Object3D} parentMesh
     * @param {number} [radius]
     */
    constructor(condition, parentMesh, radius = 1) {
        this.condition = condition;
        this.parentMesh = parentMesh;
        this.radius = radius;
        /** @type {THREE.Object3D|null} Points, LineSegments, or a Group depending on condition. */
        this.mesh = null;
        /** @type {{mesh: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>, basePos: THREE.Vector3, speed: number}[]} */
        this.particles = [];
        this.time = 0;

        this.init();
    }

    init() {
        switch (this.condition) {
            case 'clear':
                this.createSparkleParticles();
                break;
            case 'cloudy':
                this.createCloudParticles();
                break;
            case 'rain':
                this.createRainParticles();
                break;
            case 'snow':
                this.createSnowParticles();
                break;
            case 'storm':
                this.createStormParticles();
                break;
            default:
                this.createSparkleParticles();
        }
    }

    createSparkleParticles() {
        // Few bright sparkle particles for clear sky
        const count = 8;
        const geometry = new THREE.BufferGeometry();
        const positions = new Float32Array(count * 3);
        const sizes = new Float32Array(count);
        const phases = new Float32Array(count);

        for (let i = 0; i < count; i++) {
            const angle = Math.random() * Math.PI * 2;
            const r = Math.random() * this.radius * 0.8;
            positions[i * 3] = Math.cos(angle) * r;
            positions[i * 3 + 1] = Math.random() * 4 - 1;
            positions[i * 3 + 2] = Math.sin(angle) * r;
            sizes[i] = 0.1 + Math.random() * 0.15;
            phases[i] = Math.random() * Math.PI * 2;
        }

        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
        geometry.setAttribute('phase', new THREE.BufferAttribute(phases, 1));

        const material = new THREE.PointsMaterial({
            color: 0xffffaa,
            size: 0.15,
            transparent: true,
            opacity: 0.8,
            blending: THREE.AdditiveBlending,
            depthWrite: false
        });

        this.mesh = new THREE.Points(geometry, material);
        this.parentMesh.add(this.mesh);
    }

    createCloudParticles() {
        // Soft cloud puffs using small spheres
        const count = 5;
        const group = new THREE.Group();

        for (let i = 0; i < count; i++) {
            const size = 0.3 + Math.random() * 0.4;
            const geometry = new THREE.SphereGeometry(size, 8, 6);
            const material = new THREE.MeshBasicMaterial({
                color: 0xffffff,
                transparent: true,
                opacity: 0.3 + Math.random() * 0.3
            });
            const puff = new THREE.Mesh(geometry, material);

            const angle = Math.random() * Math.PI * 2;
            const r = Math.random() * this.radius * 0.6;
            puff.position.set(Math.cos(angle) * r, 1 + Math.random() * 2, Math.sin(angle) * r);

            group.add(puff);
            this.particles.push({
                mesh: puff,
                basePos: puff.position.clone(),
                speed: 0.2 + Math.random() * 0.3
            });
        }

        this.mesh = group;
        this.parentMesh.add(this.mesh);
    }

    createRainParticles() {
        // Vertical rain streaks
        const count = 30;
        const geometry = new THREE.BufferGeometry();
        const positions = new Float32Array(count * 6); // Line segments
        const velocities = new Float32Array(count);

        for (let i = 0; i < count; i++) {
            const angle = Math.random() * Math.PI * 2;
            const r = Math.random() * this.radius * 0.9;
            const x = Math.cos(angle) * r;
            const z = Math.sin(angle) * r;
            const y = Math.random() * 5;

            // Line from top to bottom
            positions[i * 6] = x;
            positions[i * 6 + 1] = y;
            positions[i * 6 + 2] = z;
            positions[i * 6 + 3] = x;
            positions[i * 6 + 4] = y - 0.5;
            positions[i * 6 + 5] = z;

            velocities[i] = -0.1 - Math.random() * 0.1;
        }

        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

        const material = new THREE.LineBasicMaterial({
            color: 0x88ccff,
            transparent: true,
            opacity: 0.6
        });

        this.mesh = new THREE.LineSegments(geometry, material);
        this.velocities = velocities;
        this.parentMesh.add(this.mesh);
    }

    createSnowParticles() {
        // Falling white particles
        const count = 20;
        const geometry = new THREE.BufferGeometry();
        const positions = new Float32Array(count * 3);
        const phases = new Float32Array(count);

        for (let i = 0; i < count; i++) {
            const angle = Math.random() * Math.PI * 2;
            const r = Math.random() * this.radius * 0.9;
            positions[i * 3] = Math.cos(angle) * r;
            positions[i * 3 + 1] = Math.random() * 5;
            positions[i * 3 + 2] = Math.sin(angle) * r;
            phases[i] = Math.random() * Math.PI * 2;
        }

        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.setAttribute('phase', new THREE.BufferAttribute(phases, 1));

        const material = new THREE.PointsMaterial({
            color: 0xffffff,
            size: 0.12,
            transparent: true,
            opacity: 0.8
        });

        this.mesh = new THREE.Points(geometry, material);
        this.parentMesh.add(this.mesh);
    }

    createStormParticles() {
        // Intense rain + dark cloud volumes
        this.createRainParticles();

        // Add dark cloud overlay
        const cloudGeo = new THREE.CylinderGeometry(this.radius * 1.1, this.radius * 1.1, 1.5, 16, 1, true);
        const cloudMat = new THREE.MeshBasicMaterial({
            color: 0x4a4a6a,
            transparent: true,
            opacity: 0.3,
            side: THREE.DoubleSide
        });
        const cloudMesh = new THREE.Mesh(cloudGeo, cloudMat);
        cloudMesh.position.y = 3;
        this.parentMesh.add(cloudMesh);
        this.stormCloud = cloudMesh;
    }

    /**
     * @param {number} delta - Seconds since the previous frame.
     * @param {number} time - Accumulated column time in seconds.
     */
    update(delta, time) {
        this.time += delta;
        if (!this.mesh) return;

        switch (this.condition) {
            case 'clear':
                this.updateSparkle(delta, time);
                break;
            case 'cloudy':
                this.updateClouds(delta, time);
                break;
            case 'rain':
                this.updateRain(delta, time);
                break;
            case 'snow':
                this.updateSnow(delta, time);
                break;
            case 'storm':
                this.updateStorm(delta, time);
                break;
        }
    }

    /**
     * @param {number} _delta
     * @param {number} time
     */
    updateSparkle(_delta, time) {
        // Twinkle effect
        const mesh = /** @type {THREE.Points<THREE.BufferGeometry, THREE.PointsMaterial>} */ (this.mesh);
        const phases = mesh.geometry.attributes.phase.array;
        const positions = mesh.geometry.attributes.position.array;

        for (let i = 0; i < phases.length; i++) {
            positions[i * 3 + 1] += Math.sin(time * 2 + phases[i]) * 0.01;
        }

        mesh.geometry.attributes.position.needsUpdate = true;
        mesh.material.opacity = 0.4 + Math.sin(time * 2) * 0.2;
    }

    /**
     * @param {number} _delta
     * @param {number} time
     */
    updateClouds(_delta, time) {
        // Gentle bobbing
        this.particles.forEach((p, i) => {
            p.mesh.position.y = p.basePos.y + Math.sin(time * p.speed + i) * 0.1;
        });
    }

    /**
     * @param {number} _delta
     * @param {number} _time
     */
    updateRain(_delta, _time) {
        const velocities = this.velocities;
        if (!velocities) return;

        const mesh = /** @type {THREE.LineSegments} */ (this.mesh);
        const positions = mesh.geometry.attributes.position.array;

        for (let i = 0; i < velocities.length; i++) {
            const i6 = i * 6;

            // Move rain down
            positions[i6 + 1] += velocities[i];
            positions[i6 + 4] += velocities[i];

            // Reset if below bottom
            if (positions[i6 + 1] < -2.5) {
                positions[i6 + 1] = 2.5;
                positions[i6 + 4] = 2.0;
            }
        }

        mesh.geometry.attributes.position.needsUpdate = true;
    }

    /**
     * @param {number} _delta
     * @param {number} time
     */
    updateSnow(_delta, time) {
        const mesh = /** @type {THREE.Points} */ (this.mesh);
        const positions = mesh.geometry.attributes.position.array;
        const phases = mesh.geometry.attributes.phase.array;

        for (let i = 0; i < phases.length; i++) {
            const i3 = i * 3;

            // Fall down slowly
            positions[i3 + 1] -= 0.03;

            // Flutter side to side
            positions[i3] += Math.sin(time * 2 + phases[i]) * 0.01;
            positions[i3 + 2] += Math.cos(time * 1.5 + phases[i]) * 0.01;

            // Reset if below bottom
            if (positions[i3 + 1] < -2.5) {
                positions[i3 + 1] = 2.5;
                // Randomize x/z on reset
                const angle = Math.random() * Math.PI * 2;
                const r = Math.random() * this.radius * 0.9;
                positions[i3] = Math.cos(angle) * r;
                positions[i3 + 2] = Math.sin(angle) * r;
            }
        }

        mesh.geometry.attributes.position.needsUpdate = true;
    }

    /**
     * @param {number} delta
     * @param {number} time
     */
    updateStorm(delta, time) {
        // Update rain
        this.updateRain(delta, time);

        // Flash lightning occasionally
        if (this.stormCloud && Math.random() < 0.01) {
            this.stormCloud.material.opacity = 0.6;
            setTimeout(() => {
                if (this.stormCloud) {
                    this.stormCloud.material.opacity = 0.3;
                }
            }, 100);
        }
    }

    dispose() {
        if (this.mesh) {
            // `mesh` is a Points/LineSegments (geometry + material) or a Group (neither).
            const disposable = /** @type {Partial<THREE.Mesh>} */ (this.mesh);
            if (disposable.geometry) disposable.geometry.dispose();
            if (disposable.material) {
                if (Array.isArray(disposable.material)) {
                    disposable.material.forEach((m) => m.dispose());
                } else {
                    disposable.material.dispose();
                }
            }
            this.parentMesh.remove(this.mesh);
        }
        if (this.stormCloud) {
            this.stormCloud.geometry.dispose();
            this.stormCloud.material.dispose();
            this.parentMesh.remove(this.stormCloud);
        }
        this.particles.forEach((p) => {
            if (p.mesh) {
                p.mesh.geometry.dispose();
                p.mesh.material.dispose();
            }
        });
    }
}

// --- Accuracy Ring for Historical Days ---
export class AccuracyRing {
    /**
     * @param {TimelineForecastAccuracy} accuracy
     * @param {THREE.Object3D} parentMesh
     * @param {number} radius
     */
    constructor(accuracy, parentMesh, radius) {
        this.accuracy = accuracy; // { mae, rmse, skill, tempScore }
        this.parentMesh = parentMesh;
        this.radius = radius;
        this.mesh = null;
        this.label = null;

        this.init();
    }

    init() {
        // skill is null when there's not enough data to score (legitimate no-data
        // case); treat it as 0 (lowest accuracy) which is also what `null` coerces
        // to in the arithmetic comparisons below, so this is behavior-preserving.
        const skill = this.accuracy.skill ?? 0;

        // Color based on skill score
        // Green (>0.7): Highly accurate
        // Yellow (0.3-0.7): Moderate accuracy
        // Red (<0.3): Low accuracy
        let color;
        if (skill > 0.7) {
            color = 0x4caf50; // Green
        } else if (skill > 0.3) {
            color = 0xffc107; // Yellow
        } else {
            color = 0xf44336; // Red
        }

        // Ring geometry - completeness represents skill score
        const ringRadius = this.radius * 1.3;
        const tubeRadius = 0.08;

        // Create partial torus based on completeness
        const completeness = Math.max(0.1, Math.min(1.0, skill));
        const arc = completeness * Math.PI * 2;

        const geometry = new THREE.TorusGeometry(ringRadius, tubeRadius, 8, Math.floor(32 * completeness), arc);

        const material = new THREE.MeshBasicMaterial({
            color: color,
            transparent: true,
            opacity: 0.8
        });

        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.rotation.x = Math.PI / 2; // Lay flat around column
        this.mesh.position.y = -2; // At base of column

        this.parentMesh.add(this.mesh);

        // Add glow effect
        const glowGeo = new THREE.TorusGeometry(ringRadius, tubeRadius * 2, 8, Math.floor(32 * completeness), arc);
        const glowMat = new THREE.MeshBasicMaterial({
            color: color,
            transparent: true,
            opacity: 0.3
        });
        this.glowMesh = new THREE.Mesh(glowGeo, glowMat);
        this.glowMesh.rotation.x = Math.PI / 2;
        this.glowMesh.position.y = -2;
        this.parentMesh.add(this.glowMesh);
    }

    dispose() {
        if (this.mesh) {
            this.mesh.geometry.dispose();
            this.mesh.material.dispose();
            this.parentMesh.remove(this.mesh);
        }
        if (this.glowMesh) {
            this.glowMesh.geometry.dispose();
            this.glowMesh.material.dispose();
            this.parentMesh.remove(this.glowMesh);
        }
    }
}

// --- Pressure Ring: a continuous barometric cue crowning every column ---
export class PressureRing {
    /**
     * @param {number|null|undefined} pressure - Day-mean sea-level pressure, hPa.
     * @param {THREE.Object3D} parentMesh
     * @param {number} radius - Column radius.
     * @param {number} height - Column height.
     */
    constructor(pressure, parentMesh, radius, height) {
        this.anomaly = getPressureAnomaly(pressure); // -1 (low/unsettled) .. +1 (high/fair)
        this.parentMesh = parentMesh;
        this.time = 0;
        this.baseOpacity = 0;
        this.pulseSpeed = 0;
        this.pulseAmount = 0;
        /** @type {THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>|null} */
        this.mesh = null;
        /** @type {THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>|null} */
        this.glowMesh = null;
        this.init(radius, height);
    }

    /**
     * @param {number} radius
     * @param {number} height
     */
    init(radius, height) {
        const anomaly = this.anomaly;
        const lowness = Math.max(0, -anomaly);
        const highness = Math.max(0, anomaly);

        // High pressure = tight, bright, crisp ring (fair/settled). Low pressure =
        // a wider, dimmer ring that pulses gently (unsettled/stormy air).
        const ringRadius = radius * (1.12 + lowness * 0.22);
        const tubeRadius = 0.05 + highness * 0.025;
        const color = new THREE.Color(0x8fa6c9) // neutral, slightly cool
            .lerp(new THREE.Color(0x6a5fa8), lowness) // low pressure — violet-grey, unsettled
            .lerp(new THREE.Color(0xf0c86a), highness); // high pressure — warm gold, fair

        this.baseOpacity = 0.35 + Math.max(lowness, highness) * 0.35;
        this.pulseSpeed = 0.8 + lowness * 2.2;
        this.pulseAmount = lowness * 0.35;

        const geometry = new THREE.TorusGeometry(ringRadius, tubeRadius, 8, 40);
        const material = new THREE.MeshBasicMaterial({
            color,
            transparent: true,
            opacity: this.baseOpacity
        });
        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.rotation.x = Math.PI / 2;
        this.mesh.position.y = height / 2 + 0.35; // Crowns the top of the column
        this.parentMesh.add(this.mesh);

        const glowGeo = new THREE.TorusGeometry(ringRadius, tubeRadius * 2.2, 8, 40);
        const glowMat = new THREE.MeshBasicMaterial({
            color,
            transparent: true,
            opacity: this.baseOpacity * 0.4
        });
        this.glowMesh = new THREE.Mesh(glowGeo, glowMat);
        this.glowMesh.rotation.x = Math.PI / 2;
        this.glowMesh.position.y = height / 2 + 0.35;
        this.parentMesh.add(this.glowMesh);
    }

    /** @param {number} delta - Seconds since the previous frame. */
    update(delta) {
        if (!this.mesh || !this.glowMesh || this.pulseAmount <= 0) return;
        this.time += delta;
        const pulse = 1 + Math.sin(this.time * this.pulseSpeed) * this.pulseAmount;
        /** @type {THREE.MeshBasicMaterial} */ (this.mesh.material).opacity = this.baseOpacity * pulse;
        /** @type {THREE.MeshBasicMaterial} */ (this.glowMesh.material).opacity = this.baseOpacity * 0.4 * pulse;
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        if (this.mesh) this.mesh.visible = visible;
        if (this.glowMesh) this.glowMesh.visible = visible;
    }

    dispose() {
        if (this.mesh) {
            this.mesh.geometry.dispose();
            this.mesh.material.dispose();
            this.parentMesh.remove(this.mesh);
            this.mesh = null;
        }
        if (this.glowMesh) {
            this.glowMesh.geometry.dispose();
            this.glowMesh.material.dispose();
            this.parentMesh.remove(this.glowMesh);
            this.glowMesh = null;
        }
    }
}

// --- Temperature Trend Indicator ---

/** Lazily-built chevron strip shared by every column's trend indicator. */
/** @type {THREE.CanvasTexture|null} */
let trendChevronTexture = null;

/**
 * A vertically tiling chevron pointing toward +Y, faded at both ends.
 * @returns {THREE.CanvasTexture}
 */
function getTrendChevronTexture() {
    if (trendChevronTexture) return trendChevronTexture;

    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));

    const stroke = ctx.createLinearGradient(0, 0, 0, size);
    stroke.addColorStop(0, 'rgba(255, 255, 255, 0)');
    stroke.addColorStop(0.5, 'rgba(255, 255, 255, 0.9)');
    stroke.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.strokeStyle = stroke;
    ctx.lineWidth = size * 0.09;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();
    ctx.moveTo(size * 0.16, size * 0.7);
    ctx.lineTo(size * 0.5, size * 0.24);
    ctx.lineTo(size * 0.84, size * 0.7);
    ctx.stroke();

    // Taper the sides so the chevron melts into the column's silhouette.
    ctx.globalCompositeOperation = 'destination-in';
    const fade = ctx.createLinearGradient(0, 0, size, 0);
    fade.addColorStop(0, 'rgba(0, 0, 0, 0)');
    fade.addColorStop(0.5, 'rgba(0, 0, 0, 1)');
    fade.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = fade;
    ctx.fillRect(0, 0, size, size);
    ctx.globalCompositeOperation = 'source-over';

    const texture = new THREE.CanvasTexture(canvas);
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    trendChevronTexture = texture;
    return texture;
}

/** °C/day of day-over-day change that saturates the trend indicator. */
export const TREND_SATURATION_C = 6;
/** Below this |°C/day| the day reads as steady and shows no chevrons. */
export const TREND_STEADY_C = 0.5;

/**
 * How strongly a day-over-day temperature change should show, 0 (steady — draw nothing)
 * to 1 (a full swing). Shared with the trend indicator so the threshold is testable.
 * @param {number} trendDelta - Day-over-day mean temperature change, in °C.
 * @returns {number}
 */
export function computeTrendStrength(trendDelta) {
    const magnitude = Math.abs(trendDelta || 0);
    return Math.min(1, Math.max(0, (magnitude - TREND_STEADY_C) / TREND_SATURATION_C));
}

/**
 * Chevrons climbing (warming) or falling (cooling) around a day column — the timeline's
 * half of the same rising/falling/steady language the clock scene's temporal band uses.
 * A steady day shows nothing at all, which is the point: only change draws the eye.
 */
export class TrendIndicator {
    /**
     * @param {number} trendDelta - Day-over-day mean temperature change, in °C.
     * @param {THREE.Object3D} parentMesh
     * @param {number} radius - Column radius.
     * @param {number} height - Column height.
     */
    constructor(trendDelta, parentMesh, radius, height) {
        this.trendDelta = trendDelta || 0;
        this.direction = Math.sign(this.trendDelta);
        this.strength = computeTrendStrength(this.trendDelta);
        /** @type {THREE.Group|null} */
        this.group = null;
        this.time = 0;

        if (this.strength <= 0) return;

        const texture = getTrendChevronTexture().clone();
        texture.needsUpdate = true;
        texture.wrapT = THREE.RepeatWrapping;
        texture.repeat.set(1, 3);
        // Cooling: flip the chevron so it points downward.
        if (this.direction < 0) {
            texture.repeat.y = -3;
            texture.offset.y = 1;
        }
        this.texture = texture;

        this.material = new THREE.MeshBasicMaterial({
            map: texture,
            color: this.direction > 0 ? new THREE.Color(0xff7a45) : new THREE.Color(0x74c7ff),
            transparent: true,
            opacity: 0.25 + this.strength * 0.45,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            side: THREE.DoubleSide
        });

        const geometry = new THREE.PlaneGeometry(radius * 1.35, height * 0.92);
        this.group = new THREE.Group();
        for (const rotation of [0, Math.PI / 2]) {
            const plane = new THREE.Mesh(geometry.clone(), this.material);
            plane.rotation.y = rotation;
            plane.position.set(Math.sin(rotation) * radius * 1.04, 0, Math.cos(rotation) * radius * 1.04);
            this.group.add(plane);
        }
        parentMesh.add(this.group);
    }

    /**
     * @param {number} delta - Seconds since the previous frame.
     */
    update(delta) {
        if (!this.group || !this.texture || !this.material) return;
        this.time += delta;
        // Chevrons travel the way the temperature is going: up as it warms, down as it cools.
        this.texture.offset.y += delta * (0.12 + this.strength * 0.3) * (this.direction > 0 ? 1 : -1);
        this.material.opacity =
            (0.25 + this.strength * 0.45) * (0.82 + Math.sin(this.time * 1.6) * 0.18 * this.strength);
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        if (this.group) this.group.visible = visible;
    }

    dispose() {
        if (!this.group) return;
        for (const child of this.group.children) {
            /** @type {THREE.Mesh} */ (child).geometry?.dispose();
        }
        this.group.parent?.remove(this.group);
        this.material?.dispose();
        this.texture?.dispose();
        this.group = null;
    }
}

// --- Cloud Strata (#194) ---

/** The low / mid / high decks around a column: height on the column, reach, colour, drift. */
export const CLOUD_STRATA_CONFIG = Object.freeze({
    layers: Object.freeze([
        Object.freeze({
            key: 'low',
            y: 0.1,
            outer: 1.78,
            color: 0xc4ccd6,
            maxOpacity: 0.78,
            spin: 0.05,
            streaky: false
        }),
        Object.freeze({
            key: 'mid',
            y: 0.26,
            outer: 1.62,
            color: 0xdfe5ec,
            maxOpacity: 0.62,
            spin: 0.08,
            streaky: false
        }),
        Object.freeze({ key: 'high', y: 0.41, outer: 1.5, color: 0xf3f7ff, maxOpacity: 0.5, spin: 0.13, streaky: true })
    ]),
    /** Fractions below this draw nothing: a clear layer is simply absent. */
    minFraction: 0.04,
    /** Opacity of the thinnest visible deck, before the fraction scales it up. */
    baseOpacity: 0.12
});

/** @type {Record<'puffy'|'streaky', THREE.CanvasTexture|null>} */
const strataTextures = { puffy: null, streaky: null };

/**
 * Lazily-built deck textures shared by every column: soft puffs for the low and
 * mid decks, long thin arcs for cirrus. Seeded, so every load draws the same sky.
 * @param {'puffy'|'streaky'} kind
 * @returns {THREE.CanvasTexture}
 */
function getStrataTexture(kind) {
    const cached = strataTextures[kind];
    if (cached) return cached;
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    let seed = kind === 'puffy' ? 0x194a : 0x194c;
    const rand = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 2 ** 32;
    };
    const c = size / 2;
    if (kind === 'puffy') {
        for (let i = 0; i < 70; i++) {
            const angle = rand() * Math.PI * 2;
            const r = c * (0.62 + rand() * 0.32);
            const x = c + Math.cos(angle) * r;
            const y = c + Math.sin(angle) * r;
            const blob = size * (0.05 + rand() * 0.07);
            const g = ctx.createRadialGradient(x, y, 0, x, y, blob);
            g.addColorStop(0, 'rgba(255,255,255,0.55)');
            g.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(x, y, blob, 0, Math.PI * 2);
            ctx.fill();
        }
    } else {
        ctx.lineCap = 'round';
        for (let i = 0; i < 18; i++) {
            const r = c * (0.66 + rand() * 0.28);
            const start = rand() * Math.PI * 2;
            ctx.strokeStyle = `rgba(255,255,255,${0.35 + rand() * 0.4})`;
            ctx.lineWidth = 1 + rand() * 2;
            ctx.beginPath();
            ctx.arc(c, c, r, start, start + 0.5 + rand() * 0.9);
            ctx.stroke();
        }
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    strataTextures[kind] = texture;
    return texture;
}

/**
 * Opacity of one deck for its fraction (0 hides it).
 * @param {number} fraction 0–1
 * @param {number} maxOpacity
 */
export function strataOpacity(fraction, maxOpacity) {
    const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
    if (f < CLOUD_STRATA_CONFIG.minFraction) return 0;
    const base = CLOUD_STRATA_CONFIG.baseOpacity;
    return base + (maxOpacity - base) * f;
}

/**
 * The day's low / mid / high cloud split as three translucent decks around the
 * column, at three heights: a front reads as a stack, a cirrus day as one thin
 * high ring. Drawn only from measured layer data; no text.
 */
export class CloudStrata {
    /**
     * @param {CloudLayerFractions} fractions
     * @param {THREE.Object3D} parentMesh
     * @param {number} radius - Column radius.
     * @param {number} height - Column height.
     */
    constructor(fractions, parentMesh, radius, height) {
        this.group = new THREE.Group();
        this.group.name = 'CloudStrata';
        /** @type {Array<{mesh: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>, spin: number}>} */
        this.decks = [];
        for (const layer of CLOUD_STRATA_CONFIG.layers) {
            const fraction = fractions[/** @type {'low'|'mid'|'high'} */ (layer.key)];
            const opacity = strataOpacity(fraction, layer.maxOpacity);
            if (opacity <= 0) continue;
            const geometry = new THREE.RingGeometry(radius * 1.04, radius * layer.outer, 48, 1);
            const material = new THREE.MeshBasicMaterial({
                color: layer.color,
                map: getStrataTexture(layer.streaky ? 'streaky' : 'puffy'),
                transparent: true,
                opacity,
                depthWrite: false,
                side: THREE.DoubleSide
            });
            const mesh = new THREE.Mesh(geometry, material);
            mesh.rotation.x = -Math.PI / 2;
            mesh.position.y = height * layer.y;
            mesh.name = `CloudStrata.${layer.key}`;
            mesh.userData.fraction = fraction;
            this.group.add(mesh);
            this.decks.push({ mesh, spin: layer.spin });
        }
        parentMesh.add(this.group);
    }

    /** @param {number} delta - Seconds since the previous frame. */
    update(delta) {
        // Each deck turns on its own wind: the higher, the faster.
        for (const deck of this.decks) deck.mesh.rotation.z -= delta * deck.spin;
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        this.group.visible = visible;
    }

    dispose() {
        for (const deck of this.decks) {
            deck.mesh.geometry.dispose();
            deck.mesh.material.dispose();
        }
        this.decks = [];
        this.group.parent?.remove(this.group);
    }
}

/**
 * The temperature → height scale every column shares, so ghost bands and range
 * rings can be compared from day to day.
 * @param {Array<{tempMin: number|null, tempMax: number|null, normal?: ClimatologyDayNormal|null, uncertainty?: TimelineDayData['uncertainty']}>} days
 * @returns {{min: number, max: number}|null} null when no day has a temperature
 */
export function temperatureScale(days) {
    const values = days
        .flatMap((d) => [
            d.tempMin,
            d.tempMax,
            d.normal?.min,
            d.normal?.max,
            d.uncertainty?.min.low,
            d.uncertainty?.max.high
        ])
        .filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (values.length === 0) return null;
    const min = Math.min(.../** @type {number[]} */ (values));
    const max = Math.max(.../** @type {number[]} */ (values));
    return { min, max: max > min ? max : min + 1 };
}

/**
 * Height on a column (local, centred on 0) of a temperature on the shared scale.
 * The ends are inset so a ring never sits on a cap.
 * @param {number} temp
 * @param {{min: number, max: number}} scale
 * @param {number} height column height
 */
export function temperatureToY(temp, scale, height) {
    const k = Math.max(0, Math.min(1, (temp - scale.min) / (scale.max - scale.min)));
    return height * (0.08 + 0.84 * k - 0.5);
}

/**
 * The climate normal as a pale ghost sleeve from the normal low to the normal
 * high, with the day's own low and high as a cool and a warm ring. Rings above
 * the sleeve mean a warm day, below it a cold one.
 */
export class NormalBand {
    /**
     * @param {{tempMin: number|null, tempMax: number|null, normal: ClimatologyDayNormal}} day
     * @param {{min: number, max: number}} scale
     * @param {THREE.Object3D} parentMesh
     * @param {number} radius
     * @param {number} height
     */
    constructor(day, scale, parentMesh, radius, height) {
        this.group = new THREE.Group();
        const low = temperatureToY(day.normal.min, scale, height);
        const high = temperatureToY(day.normal.max, scale, height);

        const sleeve = new THREE.Mesh(
            new THREE.CylinderGeometry(radius * 1.12, radius * 1.12, Math.max(0.04, high - low), 32, 1, true),
            new THREE.MeshBasicMaterial({
                color: 0xffffff,
                transparent: true,
                opacity: 0.38,
                depthWrite: false,
                side: THREE.DoubleSide
            })
        );
        sleeve.position.y = (low + high) / 2;
        this.group.add(sleeve);

        /**
         * @param {number} y
         * @param {number} color
         * @param {number} tube
         * @param {number} opacity
         */
        const ring = (y, color, tube, opacity) => {
            const mesh = new THREE.Mesh(
                new THREE.TorusGeometry(radius * 1.13, tube, 6, 40),
                new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false })
            );
            mesh.rotation.x = Math.PI / 2;
            mesh.position.y = y;
            this.group.add(mesh);
        };
        ring(low, 0xffffff, 0.028, 0.85);
        ring(high, 0xffffff, 0.028, 0.85);
        if (day.tempMin != null) ring(temperatureToY(day.tempMin, scale, height), 0x6fc3ff, 0.035, 0.95);
        if (day.tempMax != null) ring(temperatureToY(day.tempMax, scale, height), 0xff9a4d, 0.035, 0.95);

        parentMesh.add(this.group);
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        this.group.visible = visible;
    }

    dispose() {
        this.group.removeFromParent();
        for (const child of this.group.children) {
            const mesh = /** @type {THREE.Mesh<THREE.BufferGeometry, THREE.Material>} */ (child);
            mesh.geometry.dispose();
            mesh.material.dispose();
        }
        this.group.clear();
    }
}

export const UNCERTAINTY_CONFIG = Object.freeze({
    /** Just outside the normal sleeve and its rings (1.12-1.165). */
    radius: 1.19,
    /** A sure forecast is still a thin line: only a missing one draws nothing. */
    minHeight: 0.08,
    /** Opacity at the forecast temperature, from a thin band to one `wideFraction` of the column tall. */
    thinOpacity: 0.7,
    wideOpacity: 0.5,
    wideFraction: 0.4,
    /** Opacity left at the ends of the range, relative to the forecast temperature. */
    edgeFade: 0.2,
    highColor: 0xff9a4d,
    lowColor: 0x6fc3ff
});

/**
 * Where a range sits on a column: crisp and bright when narrow, tall and faint
 * when wide.
 * @param {{low: number, high: number}} range
 * @param {number} forecast the temperature the column shows, inside the range
 * @param {{min: number, max: number}} scale
 * @param {number} height column height
 * @returns {{bottom: number, peak: number, top: number, opacity: number}|null} null for an unusable range
 */
export function uncertaintySpan(range, forecast, scale, height) {
    if (!(range.low <= forecast && forecast <= range.high)) return null;
    const { minHeight, thinOpacity, wideOpacity, wideFraction } = UNCERTAINTY_CONFIG;
    const peak = temperatureToY(forecast, scale, height);
    const bottom = Math.min(temperatureToY(range.low, scale, height), peak - minHeight / 2);
    const top = Math.max(temperatureToY(range.high, scale, height), peak + minHeight / 2);
    const wide = Math.min(1, (top - bottom) / (height * wideFraction));
    return { bottom, peak, top, opacity: thinOpacity + (wideOpacity - thinOpacity) * wide };
}

/**
 * The ensemble's spread as a soft ribbon around the day's high (warm) and one
 * around its low (cool), brightest at the forecast temperature.
 */
export class UncertaintyBand {
    /**
     * @param {{tempMin: number|null, tempMax: number|null, uncertainty: NonNullable<TimelineDayData['uncertainty']>}} day
     * @param {{min: number, max: number}} scale
     * @param {THREE.Object3D} parentMesh
     * @param {number} radius
     * @param {number} height
     */
    constructor(day, scale, parentMesh, radius, height) {
        this.group = new THREE.Group();
        this.group.name = 'UncertaintyBand';
        /** @type {THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>[]} */
        this.ribbons = [];

        /**
         * @param {string} name
         * @param {EnsembleRange} range
         * @param {number|null} forecast
         * @param {number} color
         */
        const ribbon = (name, range, forecast, color) => {
            const span = forecast == null ? null : uncertaintySpan(range, forecast, scale, height);
            if (!span) return;
            const r = radius * UNCERTAINTY_CONFIG.radius;
            // Three rows of vertices, top to bottom: range top, forecast, range bottom.
            const geometry = new THREE.CylinderGeometry(r, r, 1, 32, 2, true);
            const position = geometry.attributes.position;
            const colors = new Float32Array(position.count * 4).fill(1);
            for (let i = 0; i < position.count; i++) {
                const row = Math.sign(Math.round(position.getY(i) * 2));
                position.setY(i, row > 0 ? span.top : row < 0 ? span.bottom : span.peak);
                colors[i * 4 + 3] = row === 0 ? 1 : UNCERTAINTY_CONFIG.edgeFade;
            }
            geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
            geometry.computeBoundingSphere();
            const mesh = new THREE.Mesh(
                geometry,
                new THREE.MeshBasicMaterial({
                    color,
                    vertexColors: true,
                    transparent: true,
                    opacity: span.opacity,
                    depthWrite: false,
                    side: THREE.DoubleSide
                })
            );
            mesh.name = `UncertaintyBand.${name}`;
            // After the columns: sorted by centre, a column would paint over its own ribbon.
            mesh.renderOrder = 1;
            // Picking is the column's job.
            mesh.raycast = () => {};
            this.group.add(mesh);
            this.ribbons.push(mesh);
        };
        ribbon('high', day.uncertainty.max, day.tempMax, UNCERTAINTY_CONFIG.highColor);
        ribbon('low', day.uncertainty.min, day.tempMin, UNCERTAINTY_CONFIG.lowColor);

        parentMesh.add(this.group);
    }

    /** @param {boolean} visible */
    setVisible(visible) {
        this.group.visible = visible;
    }

    dispose() {
        this.group.removeFromParent();
        for (const mesh of this.ribbons) {
            mesh.geometry.dispose();
            mesh.material.dispose();
        }
        this.ribbons = [];
        this.group.clear();
    }
}
