'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// The module reads its configuration at require time, so the environment has to
// be set before the first require. A key is supplied because api-server refuses
// to run unauthenticated, and the scheduler stays off so nothing calls out.
process.env.API_KEY = process.env.API_KEY || 'test-api-key';
process.env.TIKTOK_CHANNEL_SCHEDULER_ENABLED = 'false';
process.env.TIKTOK_CHANNEL_SOURCE_DATABASE_URL = '';

const { app } = require('./api-server');
const API_KEY = process.env.API_KEY;

// Requiring the module must not launch Chromium, so every case below is one
// that resolves before a route reaches the browser supervisor.
let server;
let origin;

test.before(async () => {
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    await new Promise(resolve => server.close(resolve));
});

function call(path, { key, method = 'GET' } = {}) {
    return fetch(`${origin}${path}`, {
        method,
        headers: key ? { 'X-API-Key': key } : {}
    });
}

test('healthz is public and reports the browser as not ready', async () => {
    const response = await call('/healthz');

    assert.equal(response.status, 503, 'no browser was launched in this test run');
    const body = await response.json();
    assert.equal(body.browserReady, false);
    assert.equal(body.browser.state, 'idle');
    assert.equal(body.pages.active, 0);
});

test('healthz exposes the supervisor and page-limiter counters', async () => {
    const body = await (await call('/healthz')).json();

    for (const field of ['state', 'ready', 'launches', 'disconnects', 'retryAfterMs']) {
        assert.ok(field in body.browser, `/healthz should report browser.${field}`);
    }
    assert.equal(typeof body.pages.maxConcurrent, 'number');
});

test('every /api route rejects a request with no key', async () => {
    for (const path of [
        '/api/channel?username=someone',
        '/api/video?username=someone&videoId=1234567890',
        '/api/shop?productId=1234567890',
        '/api/captcha/status',
        '/api/channel-scheduler/status'
    ]) {
        const response = await call(path);
        assert.equal(response.status, 401, `${path} should be unauthorized`);
        assert.equal((await response.json()).message, 'Unauthorized');
    }
});

test('a wrong key is rejected before the route runs', async () => {
    const response = await call('/api/channel?username=someone', { key: 'wrong' });

    assert.equal(response.status, 401);
});

test('input validation runs before the browser guard', async () => {
    // An authenticated request with a bad handle must fail on the handle, not
    // sit waiting for Chromium — that ordering is what keeps this test hermetic.
    const badHandle = await call('/api/channel?username=%21%21', { key: API_KEY });
    assert.equal(badHandle.status, 400);
    assert.equal((await badHandle.json()).message, 'INVALID_CHANNEL_USERNAME');

    const badMode = await call('/api/channel?username=someone&mode=sideways', {
        key: API_KEY
    });
    assert.equal(badMode.status, 400);
    assert.equal((await badMode.json()).message, 'INVALID_CHANNEL_CRAWL_MODE');

    const missingVideo = await call('/api/video?username=someone', { key: API_KEY });
    assert.equal(missingVideo.status, 400);
});

test('channel history validates its identifiers', async () => {
    const shortId = await call('/api/channel/history?username=someone&videoId=1', {
        key: API_KEY
    });
    assert.equal(shortId.status, 400);

    const badUser = await call('/api/channel/history?username=%21%21&videoId=1234567890', {
        key: API_KEY
    });
    assert.equal(badUser.status, 400);
});

test('scheduler status is readable and reports itself disabled', async () => {
    const body = await (await call('/api/channel-scheduler/status', { key: API_KEY })).json();

    assert.equal(body.status, 'success');
    assert.equal(body.scheduler.enabled, false);
    assert.equal(body.scheduler.active, false);
});

test('captcha abandon clears an idle session and stays idle', async () => {
    const response = await call('/api/captcha/abandon', {
        key: API_KEY,
        method: 'POST'
    });

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.status, 'success');
    assert.equal(body.captcha.status, 'idle');
    assert.equal(body.captcha.required, false);
});

test('an unknown path is a 404, including the removed trend endpoints', async () => {
    for (const path of ['/api/amazon/trends', '/api/etsy/trends', '/api/nope']) {
        const response = await call(path, { key: API_KEY });
        assert.equal(response.status, 404, `${path} should no longer exist`);
    }
});
