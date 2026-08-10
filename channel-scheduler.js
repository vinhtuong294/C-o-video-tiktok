'use strict';

function boundedInteger(value, fallback, minimum, maximum) {
    const parsed = Number.parseInt(value, 10);
    const candidate = Number.isFinite(parsed) ? parsed : fallback;
    return Math.max(minimum, Math.min(candidate, maximum));
}

function createChannelScheduler(options = {}) {
    if (typeof options.listActiveChannels !== 'function') {
        throw new TypeError('listActiveChannels must be a function');
    }
    if (typeof options.scrapeChannel !== 'function') {
        throw new TypeError('scrapeChannel must be a function');
    }

    const enabled = Boolean(options.enabled);
    const listActiveChannels = options.listActiveChannels;
    const scrapeChannel = options.scrapeChannel;
    const startupDelayMs = boundedInteger(options.startupDelayMs, 15_000, 0, 10 * 60_000);
    const intervalMs = boundedInteger(options.intervalMs, 15 * 60_000, 60_000, 24 * 60 * 60_000);
    const channelDelayMinMs = boundedInteger(options.channelDelayMinMs, 2_000, 0, 60_000);
    const channelDelayMaxMs = Math.max(
        channelDelayMinMs,
        boundedInteger(options.channelDelayMaxMs, 4_000, 0, 120_000)
    );
    const maxChannelsPerRun = boundedInteger(options.maxChannelsPerRun, 18, 1, 500);
    const random = typeof options.random === 'function' ? options.random : Math.random;
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const sleep = typeof options.sleep === 'function'
        ? options.sleep
        : delayMs => new Promise(resolve => setTimeout(resolve, delayMs));
    const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : () => '';
    const log = typeof options.log === 'function' ? options.log : () => {};

    let timer = null;
    let running = false;
    let lastRunAt = null;
    let lastFinishedAt = null;
    let lastError = null;
    let lastProcessed = 0;
    let lastSucceeded = 0;
    let lastFailed = 0;
    let lastSkippedReason = null;

    function randomDelay() {
        if (channelDelayMaxMs <= channelDelayMinMs) return channelDelayMinMs;
        const ratio = Math.max(0, Math.min(0.999999, Number(random()) || 0));
        return channelDelayMinMs + Math.floor(ratio * (channelDelayMaxMs - channelDelayMinMs + 1));
    }

    async function runOnce(reason = 'scheduled') {
        if (running) return { status: 'skipped', reason: 'already_running' };

        const blockedBefore = String(shouldStop() || '').trim();
        if (blockedBefore) {
            lastSkippedReason = blockedBefore;
            log(`Channel scheduler skipped: ${blockedBefore}`);
            return { status: 'skipped', reason: blockedBefore };
        }

        running = true;
        lastRunAt = now();
        lastSkippedReason = null;
        let processed = 0;
        let succeeded = 0;
        let failed = 0;
        try {
            const channels = (await listActiveChannels() || []).slice(0, maxChannelsPerRun);
            log(`Channel scheduler run (${reason}): ${channels.length} channel(s).`);

            for (const handle of channels) {
                const blockedDuring = String(shouldStop() || '').trim();
                if (blockedDuring) {
                    lastSkippedReason = blockedDuring;
                    log(`Channel scheduler stopped mid-run: ${blockedDuring}`);
                    break;
                }

                processed += 1;
                try {
                    await scrapeChannel(handle);
                    succeeded += 1;
                } catch (error) {
                    failed += 1;
                    lastError = `${handle}: ${error?.message || error}`;
                    log(`Channel scheduler failed for ${handle}: ${error?.message || error}`);
                }

                if (processed < channels.length) await sleep(randomDelay());
            }

            lastProcessed = processed;
            lastSucceeded = succeeded;
            lastFailed = failed;
            return { status: 'completed', processed, succeeded, failed };
        } catch (error) {
            lastError = error?.message || String(error);
            log(`Channel scheduler run failed: ${lastError}`);
            return { status: 'failed', error: lastError };
        } finally {
            running = false;
            lastFinishedAt = now();
        }
    }

    function scheduleNext(delayMs) {
        timer = setTimeout(async () => {
            await runOnce('scheduled');
            if (timer !== null) scheduleNext(intervalMs);
        }, delayMs);
        if (typeof timer.unref === 'function') timer.unref();
    }

    function start() {
        if (!enabled || timer !== null) return false;
        scheduleNext(startupDelayMs);
        return true;
    }

    function stop() {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    }

    function getStatus() {
        return {
            enabled,
            active: timer !== null,
            running,
            intervalMs,
            maxChannelsPerRun,
            lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
            lastFinishedAt: lastFinishedAt ? new Date(lastFinishedAt).toISOString() : null,
            lastProcessed,
            lastSucceeded,
            lastFailed,
            lastSkippedReason,
            lastError
        };
    }

    return { start, stop, runOnce, getStatus };
}

module.exports = { createChannelScheduler };
