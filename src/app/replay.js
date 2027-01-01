import { showToast } from '../ui.js';
import { t } from '../i18n/strings.js';

/**
 * The replay's launcher. The feature itself (`src/replay/`, the `replay` chunk)
 * loads on first use.
 * @param {{
 *   state: AppState,
 *   weatherService: import('../weather.js').WeatherService,
 *   groundEffects: any,
 *   modeController: import('../ModeController.js').ModeController
 * }} deps
 */
export function createReplayLauncher(deps) {
    const { state, modeController } = deps;
    /** @type {import('../replay/ReplayController.js').ReplayController|null} */
    let controller = null;

    /** @param {import('../replay/ReplayController.js').ReplayOpenOptions} [options] */
    async function open(options) {
        try {
            if (!controller) {
                const { ReplayController } = await import('../replay/ReplayController.js');
                controller ??= new ReplayController(deps);
            }
        } catch (error) {
            console.warn('Replay could not be loaded:', error);
            showToast(t('replayUnavailable'), 'error');
            return false;
        }
        return controller.open(options);
    }

    const toggle = () => {
        if (state.replay) controller?.close();
        else void open();
    };

    document.getElementById('replay-open')?.addEventListener('click', toggle);
    // "Replay this day" in the timeline's detail panel.
    window.addEventListener('replayday', async (event) => {
        const { date } = /** @type {CustomEvent<{date: string}>} */ (event).detail;
        await modeController.switchMode('clock');
        await open({ date });
    });

    return {
        open,
        toggle,
        togglePlay: () => controller?.togglePlay(),
        cycleRate: () => controller?.cycleRate(),
        getState: () => controller?.getState() ?? null,
        /**
         * Show a shared link's moment from the record when it lies before the
         * live timeline, which would otherwise hold its first hour there.
         * @param {number} time epoch ms
         */
        async openSharedMoment(time) {
            const first = state.weatherData?.timeline?.[0]?.time;
            if (first && time < first.getTime()) await open({ at: time, toPresent: true });
        }
    };
}
