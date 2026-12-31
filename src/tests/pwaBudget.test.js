import { describe, expect, it } from 'vitest';
import {
    BUDGETS,
    OPTIONAL_FEATURES,
    checkPwaAssets,
    chunkFileNames,
    chunkName,
    workerOutput
} from '../../scripts/pwa-assets.mjs';

const APP = 'assets/app-AAAAAAAA.js';
const ENTRY = 'assets/index-BBBBBBBB.js';

/** A minimal build that satisfies the policy. */
function makeBuild() {
    const optional = OPTIONAL_FEATURES.flatMap((feature) => feature.chunks).map(
        (name) => `assets/optional/${name}-CCCC_-CC.js`
    );
    const shell = ['index.html', ENTRY, APP];
    return {
        files: new Map([...shell, ...optional].map((path) => [path, 1000])),
        precache: [...shell],
        bootRoots: [ENTRY],
        staticImports: new Map([[ENTRY, [APP]]]),
        isCacheFirst: () => true
    };
}

const violationsOf = (build) => checkPwaAssets(build).violations.join('\n');

describe('PWA asset policy', () => {
    it('accepts a build whose opt-in assets are left to the runtime cache', () => {
        const report = checkPwaAssets(makeBuild());
        expect(report.violations).toEqual([]);
        expect(report.bootBytes).toBe(2000);
        expect(report.precacheBytes).toBe(3000);
    });

    it('rejects a precached opt-in asset', () => {
        const build = makeBuild();
        build.precache.push('assets/optional/render.worker-CCCC_-CC.js');
        expect(violationsOf(build)).toMatch(/opt-in asset .*render\.worker.* is precached/);
    });

    it('rejects a default asset that would be missing offline', () => {
        const build = makeBuild();
        build.files.set('assets/timeline-DDDDDDDD.js', 1000);
        expect(violationsOf(build)).toMatch(/timeline.* is not precached/);
    });

    it('rejects a static import of an opt-in asset', () => {
        const build = makeBuild();
        build.staticImports.set(APP, ['assets/optional/satellites-CCCC_-CC.js']);
        expect(violationsOf(build)).toMatch(/statically imports the opt-in asset/);
    });

    it('rejects an unclaimed file and one with no runtime route', () => {
        const build = makeBuild();
        build.files.set('assets/optional/surprise-DDDDDDDD.js', 1000);
        build.isCacheFirst = () => false;
        expect(violationsOf(build)).toMatch(/surprise.* is claimed by no entry/);
        expect(violationsOf(build)).toMatch(/surprise.* has no CacheFirst runtime route/);
    });

    it('rejects boot, precache and feature sizes over budget', () => {
        const build = makeBuild();
        build.files.set(APP, BUDGETS.precacheBytes);
        build.files.set('assets/optional/satellites-CCCC_-CC.js', 1_000_000);
        const violations = violationsOf(build);
        expect(violations).toMatch(/boot assets are/);
        expect(violations).toMatch(/precache is/);
        expect(violations).toMatch(/inline SGP4 .* over/);
    });

    it('names opt-in output by chunk, whatever the hash', () => {
        expect(chunkName('assets/optional/three.webgpu-DAZmq-_Q.js')).toBe('three.webgpu');
        expect(chunkFileNames({ name: 'offscreen' })).toMatch(/^assets\/optional\//);
        expect(chunkFileNames({ name: 'app' })).toBe('assets/[name]-[hash].js');
        expect(workerOutput.entryFileNames({ name: 'render.worker' })).toMatch(/^assets\/optional\//);
        expect(workerOutput.entryFileNames({ name: 'ephemeris.worker' })).toBe('assets/[name]-[hash].js');
    });
});
