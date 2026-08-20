'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApiKeyAuth } = require('./api-key-auth');

function fakeExchange({ headers = {}, remoteAddress = '203.0.113.9' } = {}) {
    const normalized = new Map(
        Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])
    );
    const res = { statusCode: null, body: null };
    let nextCalls = 0;

    return {
        req: {
            socket: { remoteAddress },
            get: name => normalized.get(String(name).toLowerCase())
        },
        res: {
            status(code) {
                res.statusCode = code;
                return this;
            },
            json(payload) {
                res.body = payload;
                return this;
            }
        },
        next: () => {
            nextCalls += 1;
        },
        result: () => ({ ...res, nextCalls })
    };
}

function run(auth, options) {
    const exchange = fakeExchange(options);
    auth(exchange.req, exchange.res, exchange.next);
    return exchange.result();
}

test('a matching key in x-api-key is allowed through', () => {
    const auth = createApiKeyAuth({ apiKey: 'super-secret' });

    const outcome = run(auth, { headers: { 'X-API-Key': 'super-secret' } });

    assert.equal(outcome.nextCalls, 1);
    assert.equal(outcome.statusCode, null);
});

test('a matching key in an Authorization bearer header is allowed through', () => {
    const auth = createApiKeyAuth({ apiKey: 'super-secret' });

    const outcome = run(auth, { headers: { Authorization: 'Bearer super-secret' } });

    assert.equal(outcome.nextCalls, 1);
});

test('a wrong or missing key is rejected with 401', () => {
    const auth = createApiKeyAuth({ apiKey: 'super-secret' });

    const wrong = run(auth, { headers: { 'X-API-Key': 'not-the-key' } });
    assert.equal(wrong.nextCalls, 0);
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.body.message, 'Unauthorized');

    const missing = run(auth);
    assert.equal(missing.nextCalls, 0);
    assert.equal(missing.statusCode, 401);
});

test('a key of the wrong length is rejected without throwing', () => {
    const auth = createApiKeyAuth({ apiKey: 'super-secret' });

    // timingSafeEqual throws on mismatched lengths, so the guard must run first.
    const short = run(auth, { headers: { 'X-API-Key': 'nope' } });
    assert.equal(short.statusCode, 401);

    const long = run(auth, { headers: { 'X-API-Key': 'super-secret-and-then-some' } });
    assert.equal(long.statusCode, 401);
});

test('private-network callers bypass the key only when that is enabled', () => {
    const withBypass = createApiKeyAuth({
        apiKey: 'super-secret',
        allowPrivateNetwork: true
    });
    const withoutBypass = createApiKeyAuth({ apiKey: 'super-secret' });

    for (const remoteAddress of [
        '127.0.0.1',
        '::1',
        '::ffff:10.1.2.3',
        '192.168.1.20',
        '172.16.0.5',
        '172.31.255.254'
    ]) {
        assert.equal(
            run(withBypass, { remoteAddress }).nextCalls,
            1,
            `${remoteAddress} should bypass when enabled`
        );
        assert.equal(
            run(withoutBypass, { remoteAddress }).statusCode,
            401,
            `${remoteAddress} should still need a key when disabled`
        );
    }
});

test('public addresses that merely look private do not bypass', () => {
    const auth = createApiKeyAuth({
        apiKey: 'super-secret',
        allowPrivateNetwork: true
    });

    // 172.32.x is outside the private 172.16–172.31 range, and 1.10.x only
    // starts with the digits of a private prefix.
    for (const remoteAddress of ['172.32.0.1', '172.15.0.1', '1.10.0.1', '203.0.113.9']) {
        assert.equal(
            run(auth, { remoteAddress }).statusCode,
            401,
            `${remoteAddress} must not be treated as private`
        );
    }
});

test('a missing API key fails closed with 503 instead of opening the API', () => {
    const auth = createApiKeyAuth({ apiKey: '' });

    const outcome = run(auth, { headers: { 'X-API-Key': 'anything' } });

    assert.equal(outcome.nextCalls, 0);
    assert.equal(outcome.statusCode, 503);
    assert.equal(outcome.body.message, 'API_KEY_NOT_CONFIGURED');
});

test('the unauthenticated override is the only way to run without a key', () => {
    const auth = createApiKeyAuth({ apiKey: '', allowUnauthenticated: true });

    assert.equal(run(auth).nextCalls, 1);
});

test('the unauthenticated override does not weaken a configured key', () => {
    const auth = createApiKeyAuth({
        apiKey: 'super-secret',
        allowUnauthenticated: true
    });

    assert.equal(run(auth, { headers: { 'X-API-Key': 'wrong' } }).statusCode, 401);
    assert.equal(run(auth, { headers: { 'X-API-Key': 'super-secret' } }).nextCalls, 1);
});

test('isAuthConfigured reports whether the service may serve /api at all', () => {
    const { isAuthConfigured } = require('./api-key-auth');

    assert.equal(isAuthConfigured({ apiKey: 'k' }), true);
    assert.equal(isAuthConfigured({ apiKey: '', allowUnauthenticated: true }), true);
    assert.equal(isAuthConfigured({ apiKey: '' }), false);
    assert.equal(isAuthConfigured({}), false);
});
