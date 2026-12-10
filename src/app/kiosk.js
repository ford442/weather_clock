/**
 * Kiosk mode: fullscreen plus a screen wake lock, toggled by #kiosk-toggle.
 * The button stays hidden on browsers that support neither.
 */
export function setupKiosk() {
    /** @type {WakeLockSentinel|null} */
    let wakeLock = null;
    const kioskToggle = document.getElementById('kiosk-toggle');
    if (!kioskToggle) return;
    const toggle = kioskToggle;
    const canWakeLock = 'wakeLock' in navigator;
    const canFullscreen = document.documentElement.requestFullscreen != null;
    if (canWakeLock || canFullscreen) {
        toggle.hidden = false;
    }

    async function requestWakeLock() {
        if (!canWakeLock) return;
        try {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.addEventListener('release', () => {
                if (wakeLock == null) toggle.classList.remove('active');
            });
        } catch (error) {
            console.warn('Wake lock request failed:', error);
        }
    }

    async function releaseWakeLock() {
        if (wakeLock) {
            try {
                await wakeLock.release();
            } catch (error) {
                console.warn('Wake lock release failed:', error);
            }
            wakeLock = null;
        }
    }

    async function enterKiosk() {
        if (canFullscreen) {
            try {
                await document.documentElement.requestFullscreen();
            } catch (error) {
                console.warn('Fullscreen request failed:', error);
            }
        }
        await requestWakeLock();
        toggle.classList.add('active');
        toggle.setAttribute('aria-pressed', 'true');
        toggle.title = 'Exit kiosk mode';
    }

    async function exitKiosk() {
        if (document.fullscreenElement && canFullscreen) {
            try {
                await document.exitFullscreen();
            } catch (error) {
                console.warn('Exit fullscreen failed:', error);
            }
        }
        await releaseWakeLock();
        toggle.classList.remove('active');
        toggle.setAttribute('aria-pressed', 'false');
        toggle.title = 'Enter kiosk mode (fullscreen + keep screen on)';
    }

    toggle.addEventListener('click', () => {
        if (toggle.classList.contains('active')) {
            exitKiosk();
        } else {
            enterKiosk();
        }
    });

    document.addEventListener('visibilitychange', () => {
        if (!toggle.classList.contains('active')) return;
        if (document.visibilityState === 'visible') {
            requestWakeLock();
        } else {
            releaseWakeLock();
        }
    });

    window.addEventListener('beforeunload', () => {
        releaseWakeLock();
    });
}
