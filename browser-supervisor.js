'use strict';

const DEFAULT_MIN_RETRY_DELAY_MS = 1_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_PAGES = 3;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 60_000;

class BrowserSupervisorError extends Error {
    constructor(code, message = code, details = {}) {
        super(message);
        this.name = 'BrowserSupervisorError';
        this.code = code;
        Object.assign(this, details);
    }
}

function boundedInteger(value, fallback, minimum, maximum) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    const candidate = Number.isFinite(parsed) ? parsed : fallback;
    return Math.max(minimum, Math.min(candidate, maximum));
}

/**
 * Owns the single long-lived Chromium instance.
 *
 * The service used to launch the browser exactly once at boot and keep the
 * handle forever. A Chromium that died — OOM, a killed tab, a protocol error —
 * left a stale object behind that still looked truthy, so `/healthz` stayed
 * green while every scrape failed. The supervisor makes readiness mean
 * "connected right now" and relaunches on demand behind an exponential backoff.
 *
 * Retries are pull-based rather than timer-based: any caller (a request, the
 * channel scheduler, the heartbeat) drives recovery, and the cooldown is the
 * only thing that decides whether an attempt is allowed yet. That keeps the
 * whole policy deterministic and testable with an injected clock.
 */
function createBrowserSupervisor(options = {}) {
    if (typeof options.launch !== 'function') {
        throw new TypeError('launch must be a function');
    }

    const launch = options.launch;
    const onReady = typeof options.onReady === 'function' ? options.onReady : null;
    const minRetryDelayMs = boundedInteger(options.minRetryDelayMs, DEFAULT_MIN_RETRY_DELAY_MS, 100, 60_000);
    const maxRetryDelayMs = Math.max(
        minRetryDelayMs,
        boundedInteger(options.maxRetryDelayMs, DEFAULT_MAX_RETRY_DELAY_MS, 100, 30 * 60_000)
    );
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const log = typeof options.log === 'function' ? options.log : () => {};

    let browser = null;
    let launching = null;
    let stopped = false;
    let consecutiveFailures = 0;
    let nextRetryAtMs = 0;
    let disconnects = 0;
    let launches = 0;
    let lastError = null;
    let lastReadyAt = null;
    let lastCrashAt = null;
    let crashed = false;

    function isConnected(candidate) {
        if (!candidate) return false;
        return typeof candidate.isConnected === 'function' ? candidate.isConnected() : true;
    }

    function isReady() {
        return !stopped && isConnected(browser);
    }

    // A live handle can go stale without the 'disconnected' event ever firing
    // (for example when Chromium is SIGKILLed). Every read reconciles.
    function reconcile() {
        if (browser && !isConnected(browser)) {
            noteDisconnect();
        }
    }

    function noteDisconnect() {
        if (!browser) return;
        browser = null;
        disconnects += 1;
        crashed = true;
        lastCrashAt = now();
        // A crash is not a launch failure. Do not make the service sit through a
        // backoff it did not earn — the next caller should try to recover at once.
        consecutiveFailures = 0;
        nextRetryAtMs = 0;
        log('Chromium disconnected; the next request will relaunch it.');
    }

    function retryAfterMs() {
        if (stopped || isReady() || launching) return 0;
        return Math.max(0, nextRetryAtMs - now());
    }

    function backoffMs() {
        const exponent = Math.max(0, consecutiveFailures - 1);
        const scaled = minRetryDelayMs * 2 ** Math.min(exponent, 20);
        return Math.min(scaled, maxRetryDelayMs);
    }

    async function launchOnce() {
        launches += 1;
        let candidate;
        try {
            candidate = await launch();
            if (!candidate) throw new Error('launch() resolved without a browser');
            if (onReady) await onReady(candidate);
        } catch (error) {
            // Never leak a Chromium whose post-launch setup failed.
            if (candidate) await Promise.resolve(candidate.close?.()).catch(() => {});
            consecutiveFailures += 1;
            lastError = error?.message || String(error);
            nextRetryAtMs = now() + backoffMs();
            log(`Chromium launch failed (attempt ${consecutiveFailures}): ${lastError}`);
            throw new BrowserSupervisorError('BROWSER_LAUNCH_FAILED', 'BROWSER_LAUNCH_FAILED', {
                reason: lastError,
                retryAfterMs: Math.max(0, nextRetryAtMs - now())
            });
        }

        if (typeof candidate.on === 'function') {
            candidate.on('disconnected', () => {
                if (browser === candidate) noteDisconnect();
            });
        }

        browser = candidate;
        crashed = false;
        consecutiveFailures = 0;
        nextRetryAtMs = 0;
        lastError = null;
        lastReadyAt = now();
        log('Chromium is ready.');
        return candidate;
    }

    async function ensureBrowser() {
        if (stopped) throw new BrowserSupervisorError('BROWSER_STOPPED');

        reconcile();
        if (isReady()) return browser;
        if (launching) return launching;

        const waitMs = Math.max(0, nextRetryAtMs - now());
        if (waitMs > 0) {
            throw new BrowserSupervisorError('BROWSER_NOT_READY', 'BROWSER_NOT_READY', {
                reason: lastError,
                retryAfterMs: waitMs
            });
        }

        launching = launchOnce().finally(() => {
            launching = null;
        });
        return launching;
    }

    function getBrowser() {
        reconcile();
        return isReady() ? browser : null;
    }

    function getState() {
        if (stopped) return 'stopped';
        if (isReady()) return 'ready';
        if (launching) return 'launching';
        if (retryAfterMs() > 0) return 'cooldown';
        if (crashed) return 'crashed';
        return consecutiveFailures > 0 ? 'cooldown' : 'idle';
    }

    function getStatus() {
        reconcile();
        return {
            state: getState(),
            ready: isReady(),
            launches,
            disconnects,
            consecutiveFailures,
            retryAfterMs: retryAfterMs(),
            lastError,
            lastReadyAt: lastReadyAt ? new Date(lastReadyAt).toISOString() : null,
            lastCrashAt: lastCrashAt ? new Date(lastCrashAt).toISOString() : null
        };
    }

    async function close() {
        stopped = true;
        const candidate = browser;
        browser = null;
        if (candidate) await Promise.resolve(candidate.close?.()).catch(() => {});
    }

    return { ensureBrowser, getBrowser, getStatus, isReady, close };
}

/**
 * Caps how many Chromium tabs exist at once.
 *
 * Every scrape route used to call `browser.newPage()` unconditionally, so a
 * burst of requests — or one `mode=backfill` crawl holding a tab for minutes —
 * could open tabs until Chromium was OOM-killed. Callers now wait for a slot,
 * and give up rather than queueing forever.
 */
function createPageLimiter(options = {}) {
    const maxConcurrent = boundedInteger(options.maxConcurrent, DEFAULT_MAX_CONCURRENT_PAGES, 1, 32);
    const acquireTimeoutMs = boundedInteger(options.acquireTimeoutMs, DEFAULT_ACQUIRE_TIMEOUT_MS, 100, 10 * 60_000);

    let active = 0;
    const waiters = [];

    function makeSlot() {
        let released = false;
        return {
            release() {
                if (released) return;
                released = true;
                active -= 1;
                pump();
            }
        };
    }

    function pump() {
        while (active < maxConcurrent && waiters.length > 0) {
            const waiter = waiters.shift();
            clearTimeout(waiter.timer);
            active += 1;
            waiter.resolve(makeSlot());
        }
    }

    function acquire() {
        if (active < maxConcurrent) {
            active += 1;
            return Promise.resolve(makeSlot());
        }

        return new Promise((resolve, reject) => {
            const waiter = { resolve, timer: null };
            waiter.timer = setTimeout(() => {
                const index = waiters.indexOf(waiter);
                if (index >= 0) waiters.splice(index, 1);
                reject(
                    new BrowserSupervisorError('PAGE_LIMIT_TIMEOUT', 'PAGE_LIMIT_TIMEOUT', {
                        maxConcurrent,
                        acquireTimeoutMs
                    })
                );
            }, acquireTimeoutMs);
            if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
            waiters.push(waiter);
        });
    }

    function getStatus() {
        return { maxConcurrent, active, queued: waiters.length, acquireTimeoutMs };
    }

    return { acquire, getStatus };
}

module.exports = {
    BrowserSupervisorError,
    createBrowserSupervisor,
    createPageLimiter
};
