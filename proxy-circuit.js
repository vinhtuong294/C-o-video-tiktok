'use strict';

const DEFAULT_PROXY_AUTH_RETRY_COOLDOWN_MS = 60_000;
const MIN_PROXY_AUTH_RETRY_COOLDOWN_MS = 1_000;
const MAX_PROXY_AUTH_RETRY_COOLDOWN_MS = 60 * 60 * 1_000;

function normalizeCooldownMs(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return DEFAULT_PROXY_AUTH_RETRY_COOLDOWN_MS;
    return Math.max(
        MIN_PROXY_AUTH_RETRY_COOLDOWN_MS,
        Math.min(Math.trunc(parsed), MAX_PROXY_AUTH_RETRY_COOLDOWN_MS)
    );
}

function createProxyCircuit({
    cooldownMs = DEFAULT_PROXY_AUTH_RETRY_COOLDOWN_MS,
    now = Date.now
} = {}) {
    if (typeof now !== 'function') throw new TypeError('now must be a function');

    const normalizedCooldownMs = normalizeCooldownMs(cooldownMs);
    let failed = false;
    let failedAtMs = null;
    let failureContext = '';
    let recoveryProbeInFlight = false;

    function remainingCooldownMs() {
        if (!failed || failedAtMs === null) return 0;
        return Math.max(0, normalizedCooldownMs - Math.max(0, now() - failedAtMs));
    }

    function status() {
        const retryAfterMs = remainingCooldownMs();
        let state = 'closed';
        if (failed) {
            state = recoveryProbeInFlight
                ? 'half_open'
                : retryAfterMs > 0
                    ? 'open'
                    : 'recovery_ready';
        }
        return {
            failed,
            failedAt: failedAtMs === null ? null : new Date(failedAtMs).toISOString(),
            failureContext,
            state,
            retryAfterMs,
            cooldownMs: normalizedCooldownMs,
            recoveryProbeInFlight
        };
    }

    function markFailed(context = '') {
        failed = true;
        failedAtMs = now();
        failureContext = String(context || '').slice(0, 200);
        recoveryProbeInFlight = false;
        return status();
    }

    function markHealthy() {
        failed = false;
        failedAtMs = null;
        failureContext = '';
        recoveryProbeInFlight = false;
        return status();
    }

    function acquire() {
        if (!failed) {
            return { allowed: true, probe: false, retryAfterMs: 0 };
        }

        const retryAfterMs = remainingCooldownMs();
        if (retryAfterMs > 0 || recoveryProbeInFlight) {
            return {
                allowed: false,
                probe: false,
                retryAfterMs: retryAfterMs > 0 ? retryAfterMs : 1_000
            };
        }

        recoveryProbeInFlight = true;
        return { allowed: true, probe: true, retryAfterMs: 0 };
    }

    function releaseProbe(attempt, { rearmCooldown = true } = {}) {
        if (!attempt?.probe || !recoveryProbeInFlight) return status();
        recoveryProbeInFlight = false;
        if (failed && rearmCooldown) failedAtMs = now();
        return status();
    }

    return {
        acquire,
        isBlocked: () => failed,
        markFailed,
        markHealthy,
        releaseProbe,
        status
    };
}

module.exports = {
    DEFAULT_PROXY_AUTH_RETRY_COOLDOWN_MS,
    createProxyCircuit,
    normalizeCooldownMs
};
