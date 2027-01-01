/** Shared weather and rendering contracts used across the JavaScript modules. */

type QualityTier = 'low' | 'medium' | 'high';
type EffectQuality = QualityTier | 'focused' | 'thumbnail';
type PrecipitationType = 'none' | 'rain' | 'snow';
type VisualPreset = 'clear' | 'partly-cloudy' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'thunderstorm';
type AppMode = 'clock' | 'timeline' | 'forecast';

interface AtmosphereUniforms {
    turbidity: number;
    rayleigh: number;
    mieCoefficient: number;
    mieDirectionalG: number;
    sunIntensityMultiplier: number;
    ambientIntensityMultiplier: number;
    moonIntensityMultiplier: number;
    shadowRadius: number;
    fogDensityMultiplier: number;
    skyFogColor: import('three').Color;
    sunColor: import('three').Color;
    ambientColor: import('three').Color;
}

/**
 * Physical sunlight modulation for one instant (see `src/celestialLighting.js`).
 * `intensityFactor` carries only the orbital-distance term — the altitude ramp
 * lives in weatherLighting.js#getDayFactor — while `transmission` and
 * `horizonReddening` are colour inputs.
 */
interface SunlightModel {
    /** Earth–Sun distance in AU, ~0.9833 (perihelion) to ~1.0167 (aphelion). */
    distanceAu: number;
    /** Irradiance relative to the annual mean, ~0.967..1.034. */
    irradianceFactor: number;
    altitudeRad: number;
    /** Atmospheric transmission, 1 at the zenith falling to 0 at the horizon. */
    transmission: number;
    horizonReddening: number;
    /** Solar-eclipse obscuration for the observer, 0..1 (0 outside an eclipse). */
    obscuration: number;
    /** Surviving fraction of sunlight, `1 - obscuration`. */
    eclipseFactor: number;
    intensityFactor: number;
}

/**
 * Physical moonlight modulation for one instant (see `src/celestialLighting.js`):
 * the non-Lambertian lunar phase curve, the super/micromoon distance swing and
 * atmospheric extinction, plus the tint and earthshine terms they imply.
 */
interface MoonlightModel {
    illuminatedFraction: number;
    /** Sun–Moon–observer angle in degrees: 0 = full, 90 = quarter, 180 = new. */
    phaseAngleDeg: number;
    /** SunCalc's 0..1 synodic phase (0 = new, 0.5 = full). */
    synodicPhase: number;
    waxing: boolean;
    altitudeRad: number;
    /** Disk brightness relative to a full moon — ~0.09 at a quarter. */
    oppositionSurge: number;
    /** Inverse-square scale from the current Earth–Moon distance, ~0.90..1.11. */
    distanceFactor: number;
    /** Apparent angular size relative to the mean, ~0.95..1.05. */
    apparentSizeFactor: number;
    airmass: number;
    transmission: number;
    horizonReddening: number;
    /** Ashen light on the dark limb, peaking near new moon. */
    earthshine: number;
    /** Purkinje-shift weight: how far a dim phase should read blue. */
    coolShift: number;
    /** Fraction of the disk inside Earth's umbra / penumbra during a lunar eclipse, 0..1. */
    umbralFraction: number;
    penumbralFraction: number;
    /** Surviving fraction of moonlight in Earth's shadow, 1 outside an eclipse. */
    eclipseFactor: number;
    /** True ratio to a mean-distance full moon at the zenith. */
    physicalIntensityFactor: number;
    /** Tone-mapped version of the above; what renderers should multiply by. */
    intensityFactor: number;
}

/** Result of {@link AstronomyService.update} — scene-space positions plus lighting models. */
interface AstroSnapshot {
    /** Observer the snapshot was computed for, after the New York fallback — degrees. */
    latitude: number;
    /** Degrees east. */
    longitude: number;
    sunPosition: import('three').Vector3;
    moonPosition: import('three').Vector3;
    moonIllumination: { fraction: number; phase: number; angle: number };
    sunrise: Date;
    sunset: Date;
    /** Sun altitude above the horizon in radians (SunCalc's own value). */
    sunAltitude: number;
    moonAltitude: number;
    moonDistanceKm: number;
    sunlight: SunlightModel;
    moonlight: MoonlightModel;
    /** Eclipse geometry at this instant (see `src/sky/eclipses.js`). */
    eclipse?: AstroEclipseState;
}

/** Instantaneous eclipse state carried on an {@link AstroSnapshot}. */
interface AstroEclipseState {
    solar: import('./sky/eclipses.js').SolarObscuration;
    lunar: import('./sky/eclipses.js').LunarShadowState;
}

interface WeatherSnapshot {
    time?: Date;
    temp?: number;
    apparentTemp?: number;
    humidity?: number;
    uvIndex?: number;
    precipProb?: number;
    precipitation?: number;
    pressure?: number;
    weatherCode?: number;
    description?: string;
    cloudCover?: number;
    windSpeed?: number;
    windDirection?: number;
    windDir?: number;
    visibility?: number;
    rain?: number;
    showers?: number;
    snowfall?: number;
    severity?: number;
    rainIntensity?: number;
    snowIntensity?: number;
    fogIntensity?: number;
    precipType?: PrecipitationType;
    atmosphere?: AtmosphereUniforms;
    /** US AQI, attached only to the "current" snapshot (no hourly/forecast timeline for it). */
    aqi?: number | null;
    /** European AQI, attached alongside `aqi` on the "current" snapshot. */
    europeanAqi?: number | null;
    /** Column aerosol + surface dust/ozone from the Air Quality API; colours the LUT atmosphere only. */
    aerosol?: { aerosolOpticalDepth?: number | null; dust?: number | null; ozone?: number | null } | null;
    /** Pollen load 0..1 (see air-quality.js#getPollenIntensity), drives the pollen motes. */
    pollenIntensity?: number;
    /**
     * Open-Meteo's cloud layer split, 0-100 %: low (< 3 km, fog included),
     * mid (3–8 km), high (> 8 km). Absent when the source had no such column;
     * `sky/cloud-layers.js` then splits `cloudCover` by weather code instead.
     */
    cloudCoverLow?: number;
    cloudCoverMid?: number;
    cloudCoverHigh?: number;
    /** 2 m dew point, °C. With `temp` it puts the cumulus base at the lifting condensation level. */
    dewPoint?: number;
    /** Height of the 0 °C isotherm above sea level, m (forecast endpoint only). */
    freezingLevel?: number;
    /** Wind at 850 hPa (~1.5 km, the low layer's steering level): km/h, and degrees the wind blows from. */
    windSpeed850?: number;
    windDirection850?: number;
    /** Wind at 500 hPa (~5.5 km, the mid layer). */
    windSpeed500?: number;
    windDirection500?: number;
    /** Wind at 250 hPa (~10 km, the jet level where cirrus lives). */
    windSpeed250?: number;
    windDirection250?: number;
    /** Convective available potential energy, J/kg. */
    cape?: number;
    /** Open-Meteo `lightning_potential`, J/kg; only from the nowcast, and only some models carry it. */
    lightningPotential?: number;
    /** Set on the future snapshot while precipitation is on its way (see `net/nowcast.js#getArrival`). */
    arrival?: { strength: number; kind: 'rain' | 'snow' };
}

/** A span of constant precipitation rate in the nowcast; epoch ms, `rain` mm/h, `snow` cm/h. */
interface NowcastPiece {
    start: number;
    end: number;
    rain: number;
    snow: number;
}

/** Minute-resolution precipitation and lightning inputs for one place (`net/nowcast.js`). */
interface Nowcast {
    latitude: number;
    longitude: number;
    pieces: NowcastPiece[];
    instants: Array<{ time: number; lightningPotential: number | null; cape: number | null }>;
}

/** Fraction of the sky (0..1) each Open-Meteo cloud layer covers; see `sky/cloud-layers.js`. */
interface CloudLayerFractions {
    low: number;
    mid: number;
    high: number;
}

/** WeatherSnapshot after weather-simulation.js#ensureIntensities() has populated its precipitation intensities. */
interface WeatherSnapshotWithIntensities extends WeatherSnapshot {
    rainIntensity: number;
    snowIntensity: number;
    fogIntensity: number;
}

/** The single noon point a normalized daily forecast carries for 2D vignette renderers. */
interface DailyForecastHourlyPoint {
    time: string;
    temp: number | null;
    weatherCode: number;
    cloudCover: number;
    windSpeed: number;
    precipitation: number;
}

interface DailyForecastDay {
    date: string;
    weatherCode: number;
    description: string;
    condition: VisualPreset;
    tMax: number | null;
    tMin: number | null;
    tempMax: number | null;
    tempMin: number | null;
    apparentTMax: number | null;
    apparentTMin: number | null;
    precipSum: number;
    rainSum: number;
    showersSum: number;
    snowfallSum: number;
    precipProbabilityMax: number;
    windSpeedMax: number;
    windDir: number;
    cloudCover: number;
    visibility: number;
    /** Day-mean layer split; null when the response carried no layer columns. */
    cloudLayers?: CloudLayerFractions | null;
    hourly: DailyForecastHourlyPoint[];
    units: {
        temperature: string;
        speed: string;
        precipitation: string;
        visibility: string;
    };
}

/** Why geolocation did not produce a fix. `prompt` = permission not yet asked (not an error). */
type LocationFallbackReason = 'denied' | 'timeout' | 'unavailable' | 'unsupported' | 'prompt';

/** How `WeatherService.getLocation()` last resolved the location. */
interface LocationStatus {
    source: 'geolocation' | 'fallback';
    reason: LocationFallbackReason | null;
    /** Display name of the location now in use (the fallback's, when `source` is `fallback`). */
    name: string | null;
}

/**
 * Result of {@link WeatherService.fetchWeather}, assembled in
 * `weather.js#_fetchWeatherOnce` and enriched in `main.js` with air quality,
 * alerts and the 10-day daily forecast once those lazily-loaded pieces
 * arrive. This is `state.weatherData`'s shape.
 */
interface WeatherData {
    location: string | null;
    current: WeatherSnapshot;
    past: WeatherSnapshot;
    forecast: WeatherSnapshot;
    timeline: WeatherSnapshot[];
    sunrise: Date;
    sunset: Date;
    historicalYearAgo: { temp: number; weatherCode: number; description: string; date: string } | null;
    /** Populated by fetchRegionalWeather() when the Nearby tab is opened. */
    regional: Array<{ name: string; temp: number }> | null;
    accuracy: ClockForecastAccuracy | null;
    /** Attached by app/weather-flow.js once `minutely_15` resolves. */
    nowcast?: Nowcast | null;
    /** Attached by main.js after the Air Quality API resolves. */
    airQuality?: {
        usAqi?: number | null;
        europeanAqi?: number | null;
        ozone?: number | null;
        aerosolOpticalDepth?: number | null;
        dust?: number | null;
        pollen?: Record<string, number | null>;
    } | null;
    /** Attached by main.js after the NWS alerts fetch resolves. */
    alerts?: Array<{ event: string; severity: string; headline: string; description: string }>;
    /** Attached by main.js once the 10-Day Forecast View lazily loads it. */
    dailyForecast?: DailyForecastDay[];
    /** Set when fetchWeather() fell back to a stale cache entry or the last-known-good snapshot after a fetch failure. */
    isCached?: boolean;
    isOffline?: boolean;
    /** Epoch ms the stale payload was originally fetched (only with `isCached`). */
    cachedAt?: number;
    /** Why the live fetch failed (only with `isCached`); lets the UI schedule a rate-limit retry. */
    liveError?: Error;
}

/** Options for `WeatherService.fetchWeather()` / `initialize()`. */
interface FetchWeatherOptions {
    /** Called once when the first attempt fails and a retry is about to start. */
    onFirstFailure?: (error: unknown) => void;
}

/**
 * Canonical hourly point used by the 21-day timeline and 10-day forecast
 * strip (src/timeline/TimelineData.js). Deliberately narrower than
 * {@link WeatherSnapshot}, which is the clock/current-conditions hourly
 * shape — the two are kept distinct rather than unified because the timeline
 * only carries what its charts/vignettes need, while WeatherSnapshot mirrors
 * the full Open-Meteo hourly payload consumed by the 3D scene.
 */
interface TimelineHourlyPoint {
    time: string;
    temp: number | null;
    weatherCode: number;
    cloudCover: number;
    windSpeed: number;
    precipitation: number;
    /** Relative humidity, 0-100%; null when the API had no coverage for this hour. */
    humidity: number | null;
    /** Mean sea-level pressure, hPa; null when the API had no coverage for this hour. */
    pressure: number | null;
    /** Open-Meteo layer split, 0-100 %; null when the API had no coverage for this hour. */
    cloudCoverLow?: number | null;
    cloudCoverMid?: number | null;
    cloudCoverHigh?: number | null;
    /** Ensemble temperature range for this hour, as the ensemble model has it (not offset-corrected). */
    tempRange?: EnsembleRange;
}

/** What an ensemble's members say about one value: median and 10-90 % bounds, °C. */
interface EnsembleRange {
    low: number;
    median: number;
    high: number;
    /** How many members the range was drawn from. */
    members: number;
}

/** A validated ensemble forecast, keyed by location-local `YYYY-MM-DDTHH:mm` and `YYYY-MM-DD`. */
interface EnsembleRanges {
    utcOffsetSeconds: number;
    hourly: Record<string, EnsembleRange>;
    /** Ranges of the members' own daily highs (`max`) and lows (`min`). */
    daily: Record<string, { max: EnsembleRange; min: EnsembleRange }>;
}

/** One day of the 21-day timeline (10 past + today + 10 forecast). */
interface TimelineDayData {
    date: string;
    type: 'historical' | 'forecast';
    tempMax: number | null;
    tempMin: number | null;
    tempAvg: number | null;
    tempAnomaly: number;
    zScore: number;
    /** 1991-2020 normal for this calendar day; null when only an estimate is to be had. */
    normal?: ClimatologyDayNormal | null;
    weatherCode: number;
    condition: 'clear' | 'cloudy' | 'rain' | 'snow' | 'storm';
    hourly: TimelineHourlyPoint[];
    /** Day-mean relative humidity, 0-100%; null when the API had no coverage. */
    humidityAvg: number | null;
    /** Day-mean sea-level pressure, hPa; null when the API had no coverage. */
    pressureAvg: number | null;
    /** Day-mean cloud layer split; null when the API had no layer coverage for the day. */
    cloudLayers?: CloudLayerFractions | null;
    /**
     * Plausible range of the day's high and low, always containing `tempMax` / `tempMin`.
     * Forecast days only; absent when the ensemble is missing, stale or malformed.
     */
    uncertainty?: { max: EnsembleRange; min: EnsembleRange };
    /** Present only on historical days once accuracy data is available. */
    prediction?: { source: string; sampleSize: number };
    accuracy?: TimelineForecastAccuracy;
}

/** 30-year (1991-2020) daily climate normal for one day-of-year. */
interface ClimatologyDayNormal {
    mean: number;
    max: number;
    min: number;
    stdDev: number;
}

interface Climatology {
    daily: Record<number, ClimatologyDayNormal>;
    isFallback: boolean;
}

/** Open-Meteo hourly block as requested by the timeline (parallel arrays indexed by `time`). */
interface OpenMeteoTimelineHourly {
    time: string[];
    temperature_2m?: (number | null)[];
    temperature_2m_previous_day1?: (number | null)[];
    weather_code?: (number | null)[];
    cloud_cover?: (number | null)[];
    wind_speed_10m?: (number | null)[];
    precipitation?: (number | null)[];
    relative_humidity_2m?: (number | null)[];
    pressure_msl?: (number | null)[];
    cloud_cover_low?: (number | null)[];
    cloud_cover_mid?: (number | null)[];
    cloud_cover_high?: (number | null)[];
}

/** Open-Meteo daily block as requested by the timeline (parallel arrays indexed by `time`). */
interface OpenMeteoTimelineDaily {
    time: string[];
    temperature_2m_max?: (number | null)[];
    temperature_2m_min?: (number | null)[];
    temperature_2m_mean?: (number | null)[];
    weather_code?: (number | null)[];
    precipitation_sum?: (number | null)[];
}

/** Raw Open-Meteo archive / forecast / climate / previous-runs response used by TimelineData. */
interface OpenMeteoTimelineResponse {
    /** What the response's local times are offset by; the same for the whole response. */
    utc_offset_seconds?: number;
    daily?: OpenMeteoTimelineDaily;
    hourly?: OpenMeteoTimelineHourly;
}

/**
 * Timeline accuracy metrics: one-day-ahead model forecast vs. observed
 * temperature for a historical day, scored against a persistence baseline.
 * Computed by TimelineData.calculateAccuracy.
 */
interface TimelineForecastAccuracy {
    mae: number | null;
    rmse: number | null;
    skill: number | null;
    /** UI-friendly 0-1 score derived from mae; only present once attached via enrichWithAccuracy. */
    tempScore?: number;
}

/**
 * Clock/current-conditions accuracy metrics: day-1 (and day-3) mean absolute
 * error over the trailing 24 observed hours. Computed by
 * WeatherService.getPredictionAccuracy. Kept distinct from
 * {@link TimelineForecastAccuracy} since the two compare different things
 * (a single rolling 24h window vs. per-calendar-day skill-vs-persistence).
 */
interface ClockForecastAccuracy {
    mae: number;
    maeDay3: number | null;
    score: number;
    sampleSize: number;
    updatedAt: number;
}

interface EffectConfig {
    weatherCode: number;
    cloudCover: number;
    windSpeed: number;
    windDir: number;
    precipType: PrecipitationType;
    precipIntensity: number;
    rainIntensity: number;
    snowIntensity: number;
    fogIntensity: number;
    particleScale: number;
}

/**
 * Shared post-processing surface for WebGL EffectComposer and WebGPU TSL
 * bloom (see `src/webgpu/PostProcessingPipeline.js`).
 */
interface PostProcessingPipeline {
    render(): void;
    setSize(width: number, height: number): void;
    setPixelRatio(pixelRatio: number): void;
    setBloom(options?: { enabled?: boolean; strength?: number; radius?: number; threshold?: number }): void;
    setHeatShimmer(options?: { enabled?: boolean; intensity?: number }): void;
    dispose(): void;
}

interface AnimationControllerServices {
    weatherService: import('./weather.js').WeatherService;
    astronomyService: import('./astronomy.js').AstronomyService;
    ambienceEngine?: import('./audio/AmbienceEngine.js').AmbienceEngine;
}

interface Navigator {
    readonly deviceMemory?: number;
}

interface HTMLDivElement {
    _dayData?: DailyForecastDay;
}

/** Shared mutable app state owned by main.js and threaded through ModeController/AnimationController. */
interface AppState {
    weatherData: WeatherData | null;
    simulationTime: Date;
    isTimeWarping: boolean;
    isDebugMode: boolean;
    timeSpeed: number;
    reducedMotion: boolean;
    /** A shared moment holds simulationTime still until the user moves time again. */
    isTimeFrozen?: boolean;
    /** The open historical replay; while set, simulationTime is its cursor and the scene reads its weather. */
    replay?: import('./replay/ReplaySession.js').ReplaySession | null;
}

/** What `net/replayHistory.js` caches: merged hourly columns, `time` in epoch seconds. */
interface ReplayPayload {
    /** Epoch ms of the request; later hours are forecast. */
    fetchedAt: number;
    timezone: string;
    utcOffsetSeconds: number;
    hourly: Record<string, any[]>;
}

/** An unbroken run of hourly readings. */
interface ReplaySegment {
    startMs: number;
    endMs: number;
    points: WeatherSnapshot[];
}

/** A replay payload indexed by time. */
interface ReplayHistory {
    segments: ReplaySegment[];
    /** First and last instant the cursor may stand on. */
    startMs: number;
    endMs: number;
    /** Past | forecast. */
    boundaryMs: number;
    timezone: string;
    utcOffsetSeconds: number;
}

/** The bag `app/bootstrap.js#createScene3d` builds; shared by the animation loop, renderer recovery and quality tiers. */
interface Scene3D {
    scene: import('three').Scene;
    camera: import('three').PerspectiveCamera;
    renderer: import('three').WebGLRenderer | import('three/webgpu').WebGPURenderer;
    pipeline: import('./webgpu/PostProcessingPipeline.js').PostProcessingPipeline;
    sky: Awaited<ReturnType<typeof import('./scene-objects.js').setupSky>>;
    atmosphere: import('./atmosphere.js').AtmosphereController;
    sundial: ReturnType<typeof import('./sundial.js').createSundial>;
    moonGroup: import('three').Group;
    weatherEffects: import('./effects/weather-effects.js').WeatherEffects;
    ground: ReturnType<typeof import('./ground.js').createGround>;
    groundEffects: import('./effects/ground-effects.js').GroundEffects;
    sunLight: import('three').DirectionalLight;
    moonLight: import('three').DirectionalLight;
    ambientLight: import('three').AmbientLight;
    controls: import('three/addons/controls/OrbitControls.js').OrbitControls;
    gpuTimer: import('./webgpu/GpuFrameTimer.js').GpuFrameTimer;
}

interface RendererInfo {
    backend: 'webgpu' | 'webgl';
    softwareRenderer: boolean;
    logarithmicDepthBuffer: boolean;
    preserveDrawingBuffer: boolean;
    failIfMajorPerformanceCaveat: boolean;
    premultipliedAlpha: boolean;
    depth: boolean;
    stencil: boolean;
    alpha: boolean;
    adapterName: string | null;
    features: string[] | null;
    limits: Record<string, number> | null;
    contextAttributes: Record<string, boolean | number | string> | null;
}

interface Window {
    webkitAudioContext?: typeof AudioContext;
    __IS_WEBGPU__?: boolean;
    __NATIVE_BACKEND__?: string;
    __NATIVE_BACKENDS__?: Record<string, string>;
    runNativeBenchmarks?: () => Record<string, unknown>;
    aetherDebug?: Record<string, unknown>;
    aetherPerf?: Record<string, unknown>;
    modeController?: import('./ModeController.js').ModeController;
    setDebugAurora?: (kp?: number | null) => unknown;
    setDebugDailyForecast?: (...args: any[]) => any;
    setDebugForecastDay?: (...args: any[]) => any;
    setDebugTime?: (...args: any[]) => any;
    setDebugWeather?: (...args: any[]) => any;
    updateQualityButton?: (tier: QualityTier) => void;
}
