'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProxyCircuit, normalizeCooldownMs } = require('./proxy-circuit');

test('proxy circuit starts closed and allows ordinary requests', () => {
    const circuit = createProxyCircuit();

    assert.deepEqual(circuit.acquire(), {
        allowed: true,
        probe: false,
        retryAfterMs: 0
    });
    assert.equal(circuit.status().state, 'closed');
});

test('proxy circuit blocks during cooldown and permits one recovery probe', () => {
    let nowMs = Date.parse('2026-07-27T00:00:00.000Z');
    const circuit = createProxyCircuit({
        cooldownMs: 60_000,
        now: () => nowMs
    });

    circuit.markFailed('product 123');
    assert.equal(circuit.status().state, 'open');
    assert.equal(circuit.acquire().allowed, false);

    nowMs += 60_000;
    assert.deepEqual(circuit.acquire(), {
        allowed: true,
        probe: true,
        retryAfterMs: 0
    });
    assert.equal(circuit.status().state, 'half_open');
    assert.equal(circuit.acquire().allowed, false);

    circuit.markHealthy();
    assert.equal(circuit.status().state, 'closed');
    assert.equal(circuit.status().failedAt, null);
});

test('failed recovery probe rearms cooldown instead of retrying in a loop', () => {
    let nowMs = Date.parse('2026-07-27T00:00:00.000Z');
    const circuit = createProxyCircuit({
        cooldownMs: 5_000,
        now: () => nowMs
    });

    circuit.markFailed('initial');
    nowMs += 5_000;
    const probe = circuit.acquire();
    nowMs += 250;
    circuit.releaseProbe(probe);

    const blocked = circuit.acquire();
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterMs, 5_000);
});

test('new proxy authentication failure updates the retry timestamp', () => {
    let nowMs = Date.parse('2026-07-27T00:00:00.000Z');
    const circuit = createProxyCircuit({
        cooldownMs: 10_000,
        now: () => nowMs
    });

    circuit.markFailed('first');
    nowMs += 10_000;
    assert.equal(circuit.acquire().probe, true);
    nowMs += 1_000;
    circuit.markFailed('probe');

    const status = circuit.status();
    assert.equal(status.state, 'open');
    assert.equal(status.retryAfterMs, 10_000);
    assert.equal(status.failureContext, 'probe');
});

test('proxy cooldown is bounded to safe limits', () => {
    assert.equal(normalizeCooldownMs('bad'), 60_000);
    assert.equal(normalizeCooldownMs(10), 1_000);
    assert.equal(normalizeCooldownMs(10_000_000), 3_600_000);
});
