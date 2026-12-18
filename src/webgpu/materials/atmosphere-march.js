/**
 * Ray-march budgets for the Hillaire atmosphere LUTs, shared by the GLSL
 * fragment passes (`src/shaders.js`) and the TSL compute passes
 * (`AtmosphereLUT.js`). The march loops themselves stay per backend (GLSL `for`
 * vs TSL `Loop`), but every count they run comes from here, so the two can no
 * longer drift apart. Pure: no Three.js.
 */
export const ATMOSPHERE_MARCH = Object.freeze({
    /** Transmittance LUT: samples along each view ray (quadratic spacing). */
    transmittanceSteps: 40,
    /** Multiple-scattering LUT: sphere directions (Fibonacci-style) × steps per direction. */
    multiScatterDirections: 64,
    multiScatterSteps: 20,
    /** Sky-view LUT: samples along each view ray (quadratic spacing). */
    skyViewSteps: 30
});
