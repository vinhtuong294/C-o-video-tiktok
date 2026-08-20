'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    BrowserSupervisorError,
    createBrowserSupervisor,
    createPageLimiter
} = require('./browser-supervisor');

function fakeBrowser() {
    const listeners = new Map();
    return {
        connected: true,
        closed: false,
        isConnected() {
            return this.connected;
        },
        on(event, handler) {
            listeners.set(event, handler);
        },
        off(event) {
            listeners.delete(event);
        },
        async close() {
            this.closed = true;
            this.connected = false;
        },
        crash() {
            this.connected = false;
            const handler = listeners.get('disconnected');
            if (handler) handler();
        }
    };
}

test('supervisor launches once and reuses the connected browser', async () => {
    let launches = 0;
    const browser = fakeBrowser();
    const supervisor = createBrowserSupervisor({
        launch: async () => {
            launches += 1;
            return browser;
        }
    });

    assert.equal(supervisor.isReady(), false);
    assert.equal(await supervisor.ensureBrowser(), browser);
    assert.equal(await supervisor.ensureBrowser(), browser);
    assert.equal(launches, 1);
    assert.equal(supervisor.isReady(), true);
    assert.equal(supervisor.getStatus().state, 'ready');
});

test('concurrent ensureBrowser callers share a single launch', async () => {
    let launches = 0;
    const supervisor = createBrowserSupervisor({
        launch: async () => {
            launches += 1;
            await new Promise(resolve => setTimeout(resolve, 5));
            return fakeBrowser();
        }
    });

    const browsers = await Promise.all([
        supervisor.ensureBrowser(),
        supervisor.ensureBrowser(),
        supervisor.ensureBrowser()
    ]);

    assert.equal(launches, 1);
    assert.equal(browsers[0], browsers[1]);
    assert.equal(browsers[1], browsers[2]);
});

test('a disconnected browser is never reported ready and is relaunched', async () => {
    let launches = 0;
    const browsers = [fakeBrowser(), fakeBrowser()];
    const supervisor = createBrowserSupervisor({
        launch: async () => browsers[launches++]
    });

    const first = await supervisor.ensureBrowser();
    assert.equal(supervisor.isReady(), true);

    first.crash();

    assert.equal(supervisor.isReady(), false);
    assert.equal(supervisor.getBrowser(), null);
    assert.equal(supervisor.getStatus().state, 'crashed');
    assert.equal(supervisor.getStatus().disconnects, 1);

    const second = await supervisor.ensureBrowser();
    assert.equal(second, browsers[1]);
    assert.equal(launches, 2);
    assert.equal(supervisor.isReady(), true);
});

test('a browser that dies without emitting disconnected is still detected', async () => {
    let launches = 0;
    const browsers = [fakeBrowser(), fakeBrowser()];
    const supervisor = createBrowserSupervisor({
        launch: async () => browsers[launches++]
    });

    await supervisor.ensureBrowser();
    browsers[0].connected = false;

    assert.equal(supervisor.isReady(), false);
    assert.equal(await supervisor.ensureBrowser(), browsers[1]);
    assert.equal(launches, 2);
});

test('launch failures back off exponentially instead of hammering', async () => {
    let nowMs = 1_000_000;
    let launches = 0;
    const supervisor = createBrowserSupervisor({
        launch: async () => {
            launches += 1;
            throw new Error('spawn ETXTBSY');
        },
        minRetryDelayMs: 1_000,
        maxRetryDelayMs: 8_000,
        now: () => nowMs
    });

    await assert.rejects(supervisor.ensureBrowser(), /BROWSER_LAUNCH_FAILED/);
    assert.equal(launches, 1);
    assert.equal(supervisor.getStatus().state, 'cooldown');
    assert.equal(supervisor.getStatus().retryAfterMs, 1_000);

    // Traffic during the cooldown must not trigger another launch.
    await assert.rejects(supervisor.ensureBrowser(), /BROWSER_NOT_READY/);
    assert.equal(launches, 1);

    nowMs += 1_000;
    await assert.rejects(supervisor.ensureBrowser(), /BROWSER_LAUNCH_FAILED/);
    assert.equal(launches, 2);
    assert.equal(supervisor.getStatus().retryAfterMs, 2_000);

    nowMs += 2_000;
    await assert.rejects(supervisor.ensureBrowser(), /BROWSER_LAUNCH_FAILED/);
    assert.equal(launches, 3);
    assert.equal(supervisor.getStatus().retryAfterMs, 4_000);
});

test('backoff is capped and clears after a successful relaunch', async () => {
    let nowMs = 1_000_000;
    let failuresLeft = 6;
    const browser = fakeBrowser();
    const supervisor = createBrowserSupervisor({
        launch: async () => {
            if (failuresLeft-- > 0) throw new Error('no display');
            return browser;
        },
        minRetryDelayMs: 1_000,
        maxRetryDelayMs: 4_000,
        now: () => nowMs
    });

    for (let attempt = 0; attempt < 6; attempt += 1) {
        await assert.rejects(supervisor.ensureBrowser());
        nowMs += supervisor.getStatus().retryAfterMs;
    }

    assert.equal(supervisor.getStatus().retryAfterMs, 0);
    assert.equal(await supervisor.ensureBrowser(), browser);
    assert.equal(supervisor.getStatus().state, 'ready');
    assert.equal(supervisor.getStatus().consecutiveFailures, 0);
});

test('a crash resets the backoff so recovery is attempted immediately', async () => {
    let nowMs = 1_000_000;
    const first = fakeBrowser();
    const second = fakeBrowser();
    const attempts = [
        async () => {
            throw new Error('transient');
        },
        async () => first,
        async () => second
    ];
    let index = 0;
    const supervisor = createBrowserSupervisor({
        launch: () => attempts[index++](),
        minRetryDelayMs: 5_000,
        now: () => nowMs
    });

    await assert.rejects(supervisor.ensureBrowser(), /BROWSER_LAUNCH_FAILED/);
    assert.equal(supervisor.getStatus().retryAfterMs, 5_000);

    nowMs += 5_000;
    assert.equal(await supervisor.ensureBrowser(), first);
    assert.equal(supervisor.getStatus().consecutiveFailures, 0);

    first.crash();

    // A crash is not a launch failure: the next caller relaunches without waiting.
    assert.equal(supervisor.getStatus().retryAfterMs, 0);
    assert.equal(await supervisor.ensureBrowser(), second);
});

test('onReady runs after every successful launch so cookies are reloaded', async () => {
    const readyFor = [];
    let launches = 0;
    const browsers = [fakeBrowser(), fakeBrowser()];
    const supervisor = createBrowserSupervisor({
        launch: async () => browsers[launches++],
        onReady: async browser => {
            readyFor.push(browser);
        }
    });

    await supervisor.ensureBrowser();
    browsers[0].crash();
    await supervisor.ensureBrowser();

    assert.deepEqual(readyFor, [browsers[0], browsers[1]]);
});

test('a failing onReady hook does not mark the browser ready', async () => {
    const browser = fakeBrowser();
    const supervisor = createBrowserSupervisor({
        launch: async () => browser,
        onReady: async () => {
            throw new Error('cookies unreadable');
        },
        now: () => 1_000_000
    });

    await assert.rejects(supervisor.ensureBrowser(), /BROWSER_LAUNCH_FAILED/);
    assert.equal(supervisor.isReady(), false);
    assert.equal(browser.closed, true);
});

test('close stops the supervisor and releases the browser', async () => {
    const browser = fakeBrowser();
    const supervisor = createBrowserSupervisor({ launch: async () => browser });

    await supervisor.ensureBrowser();
    await supervisor.close();

    assert.equal(browser.closed, true);
    assert.equal(supervisor.isReady(), false);
    assert.equal(supervisor.getStatus().state, 'stopped');
    await assert.rejects(supervisor.ensureBrowser(), /BROWSER_STOPPED/);
});

test('supervisor errors carry a machine-readable code', async () => {
    const supervisor = createBrowserSupervisor({
        launch: async () => {
            throw new Error('boom');
        }
    });

    const error = await supervisor.ensureBrowser().catch(problem => problem);
    assert.ok(error instanceof BrowserSupervisorError);
    assert.equal(error.code, 'BROWSER_LAUNCH_FAILED');
});

test('page limiter caps concurrent pages and queues the rest', async () => {
    const limiter = createPageLimiter({ maxConcurrent: 2 });
    const order = [];

    const first = await limiter.acquire();
    const second = await limiter.acquire();
    assert.equal(limiter.getStatus().active, 2);

    const third = limiter.acquire().then(slot => {
        order.push('third');
        return slot;
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(order.length, 0, 'third caller must wait for a slot');
    assert.equal(limiter.getStatus().queued, 1);

    first.release();
    const thirdSlot = await third;
    assert.deepEqual(order, ['third']);
    assert.equal(limiter.getStatus().active, 2);

    second.release();
    thirdSlot.release();
    assert.equal(limiter.getStatus().active, 0);
    assert.equal(limiter.getStatus().queued, 0);
});

test('releasing a slot twice does not hand out extra capacity', async () => {
    const limiter = createPageLimiter({ maxConcurrent: 1 });

    const slot = await limiter.acquire();
    slot.release();
    slot.release();

    assert.equal(limiter.getStatus().active, 0);

    const next = await limiter.acquire();
    assert.equal(limiter.getStatus().active, 1);
    next.release();
});

test('page limiter gives up rather than queueing forever', async () => {
    const limiter = createPageLimiter({ maxConcurrent: 1, acquireTimeoutMs: 20 });

    const held = await limiter.acquire();
    await assert.rejects(limiter.acquire(), /PAGE_LIMIT_TIMEOUT/);
    assert.equal(limiter.getStatus().queued, 0);

    held.release();
    const next = await limiter.acquire();
    next.release();
});
