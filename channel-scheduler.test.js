const test = require('node:test');
const assert = require('node:assert/strict');
const { createChannelScheduler } = require('./channel-scheduler');

function fakeClock(start = 1_000_000) {
    let clock = start;
    const waits = [];
    return {
        now: () => clock,
        sleep: async (delayMs) => {
            waits.push(delayMs);
            clock += delayMs;
        },
        waits
    };
}

test('constructor requires listActiveChannels and scrapeChannel functions', () => {
    assert.throws(
        () => createChannelScheduler({ scrapeChannel: async () => {} }),
        TypeError
    );
    assert.throws(
        () => createChannelScheduler({ listActiveChannels: async () => [] }),
        TypeError
    );
});

test('runOnce scrapes every active channel and reports success counts', async () => {
    const scraped = [];
    const clock = fakeClock();
    const scheduler = createChannelScheduler({
        listActiveChannels: async () => ['alice', 'bob', 'carol'],
        scrapeChannel: async (handle) => { scraped.push(handle); },
        channelDelayMinMs: 2000,
        channelDelayMaxMs: 2000,
        now: clock.now,
        sleep: clock.sleep,
        random: () => 0
    });

    const result = await scheduler.runOnce('manual');
    assert.deepEqual(scraped, ['alice', 'bob', 'carol']);
    assert.deepEqual(result, { status: 'completed', processed: 3, succeeded: 3, failed: 0 });
    assert.deepEqual(clock.waits, [2000, 2000]);
});

test('a failing channel is isolated: later channels still run and the run still completes', async () => {
    const scraped = [];
    const scheduler = createChannelScheduler({
        listActiveChannels: async () => ['alice', 'bob'],
        scrapeChannel: async (handle) => {
            scraped.push(handle);
            if (handle === 'alice') throw new Error('CAPTCHA_DETECTED');
        },
        channelDelayMinMs: 0,
        channelDelayMaxMs: 0,
        sleep: async () => {}
    });

    const result = await scheduler.runOnce('manual');
    assert.deepEqual(scraped, ['alice', 'bob']);
    assert.deepEqual(result, { status: 'completed', processed: 2, succeeded: 1, failed: 1 });
    assert.match(scheduler.getStatus().lastError, /^alice: CAPTCHA_DETECTED$/);
});

test('shouldStop before a run skips it without touching the channel list', async () => {
    let listCalled = false;
    const scheduler = createChannelScheduler({
        listActiveChannels: async () => { listCalled = true; return ['alice']; },
        scrapeChannel: async () => {},
        shouldStop: () => 'CAPTCHA_DETECTED'
    });

    const result = await scheduler.runOnce('manual');
    assert.deepEqual(result, { status: 'skipped', reason: 'CAPTCHA_DETECTED' });
    assert.equal(listCalled, false);
    assert.equal(scheduler.getStatus().lastSkippedReason, 'CAPTCHA_DETECTED');
});

test('shouldStop tripped mid-run halts remaining channels', async () => {
    const scraped = [];
    let blocked = false;
    const scheduler = createChannelScheduler({
        listActiveChannels: async () => ['alice', 'bob', 'carol'],
        scrapeChannel: async (handle) => {
            scraped.push(handle);
            if (handle === 'alice') blocked = true;
        },
        shouldStop: () => (blocked ? 'PROXY_AUTH_FAILED' : ''),
        channelDelayMinMs: 0,
        channelDelayMaxMs: 0,
        sleep: async () => {}
    });

    const result = await scheduler.runOnce('manual');
    assert.deepEqual(scraped, ['alice']);
    assert.deepEqual(result, { status: 'completed', processed: 1, succeeded: 1, failed: 0 });
    assert.equal(scheduler.getStatus().lastSkippedReason, 'PROXY_AUTH_FAILED');
});

test('maxChannelsPerRun caps how many channels a single sweep processes', async () => {
    const scraped = [];
    const scheduler = createChannelScheduler({
        listActiveChannels: async () => ['a', 'b', 'c', 'd', 'e'],
        scrapeChannel: async (handle) => { scraped.push(handle); },
        maxChannelsPerRun: 2,
        channelDelayMinMs: 0,
        channelDelayMaxMs: 0,
        sleep: async () => {}
    });

    await scheduler.runOnce('manual');
    assert.deepEqual(scraped, ['a', 'b']);
});

test('a concurrent runOnce call while one is in flight is skipped as already_running', async () => {
    let release;
    const scheduler = createChannelScheduler({
        listActiveChannels: async () => ['alice'],
        scrapeChannel: () => new Promise(resolve => { release = resolve; })
    });

    const first = scheduler.runOnce('manual');
    await new Promise(resolve => setImmediate(resolve));
    const second = await scheduler.runOnce('manual');
    assert.deepEqual(second, { status: 'skipped', reason: 'already_running' });
    release();
    await first;
});

test('start() is a no-op when disabled, and getStatus reflects enabled/active', () => {
    const scheduler = createChannelScheduler({
        enabled: false,
        listActiveChannels: async () => [],
        scrapeChannel: async () => {}
    });
    assert.equal(scheduler.start(), false);
    assert.equal(scheduler.getStatus().enabled, false);
    assert.equal(scheduler.getStatus().active, false);
});

test('start() schedules a run and stop() cancels a pending one before it fires', async (t) => {
    let calls = 0;
    const scheduler = createChannelScheduler({
        enabled: true,
        startupDelayMs: 60_000,
        listActiveChannels: async () => { calls += 1; return []; },
        scrapeChannel: async () => {}
    });
    t.after(() => scheduler.stop());

    assert.equal(scheduler.start(), true);
    assert.equal(scheduler.getStatus().active, true);
    assert.equal(scheduler.start(), false, 'starting twice does not schedule a second timer');

    scheduler.stop();
    assert.equal(scheduler.getStatus().active, false);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls, 0, 'the cancelled run must never fire');
});

test('start() with a short delay actually runs and reschedules', async (t) => {
    let calls = 0;
    const scheduler = createChannelScheduler({
        enabled: true,
        startupDelayMs: 5,
        intervalMs: 60_000,
        listActiveChannels: async () => { calls += 1; return []; },
        scrapeChannel: async () => {}
    });
    t.after(() => scheduler.stop());

    scheduler.start();
    while (calls < 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(calls, 1);
    assert.equal(scheduler.getStatus().active, true);
});
