'use strict';

const crypto = require('crypto');

// 10/8, 127/8, 192.168/16 and 172.16–172.31 — anchored so that a public
// address which merely starts with the same digits (172.32.x, 1.10.x) is not
// mistaken for a private one.
const PRIVATE_ADDRESS_PATTERN =
    /^(?:::ffff:)?(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

function normalizeKey(value) {
    return typeof value === 'string' ? value : '';
}

function isPrivateAddress(remoteAddress) {
    const address = String(remoteAddress || '');
    return address === '::1' || PRIVATE_ADDRESS_PATTERN.test(address);
}

/**
 * True when the service is allowed to expose /api at all.
 *
 * Used at startup so a missing key fails the deploy instead of silently
 * publishing every scrape endpoint to the internet.
 */
function isAuthConfigured({ apiKey, allowUnauthenticated } = {}) {
    return Boolean(normalizeKey(apiKey) || allowUnauthenticated);
}

/**
 * Express middleware guarding /api.
 *
 * The previous inline version began with `if (!API_KEY) return next()`, so
 * forgetting to set API_KEY opened the whole API. Missing configuration is now
 * an error the caller sees (503) rather than an accidental public endpoint;
 * running without a key has to be asked for explicitly.
 */
function createApiKeyAuth({
    apiKey,
    allowPrivateNetwork = false,
    allowUnauthenticated = false
} = {}) {
    const expectedKey = normalizeKey(apiKey);
    const expected = expectedKey ? Buffer.from(expectedKey) : null;

    return function apiKeyAuth(req, res, next) {
        if (!expected) {
            if (allowUnauthenticated) return next();
            return res.status(503).json({
                status: 'error',
                message: 'API_KEY_NOT_CONFIGURED'
            });
        }

        if (allowPrivateNetwork && isPrivateAddress(req.socket?.remoteAddress)) {
            return next();
        }

        const authorization = req.get('authorization') || '';
        const providedKey =
            req.get('x-api-key') || authorization.replace(/^Bearer\s+/i, '');
        const provided = Buffer.from(providedKey);

        // Length is checked first because timingSafeEqual throws on a mismatch.
        const matches =
            provided.length === expected.length &&
            crypto.timingSafeEqual(provided, expected);

        if (!matches) {
            return res
                .status(401)
                .json({ status: 'error', message: 'Unauthorized' });
        }

        return next();
    };
}

module.exports = { createApiKeyAuth, isAuthConfigured };
