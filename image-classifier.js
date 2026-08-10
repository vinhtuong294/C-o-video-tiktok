const PRODUCT_IMAGE_MIN_SIDE = 240;
const PRODUCT_IMAGE_MIN_ASPECT = 0.72;
const PRODUCT_IMAGE_MAX_ASPECT = 1.38;
const CAPTCHA_IMAGE_MIN_ASPECT = 1.45;
const CAPTCHA_IMAGE_MAX_ASPECT = 2.25;

const KNOWN_CAPTCHA_IMAGE_FINGERPRINTS = Object.freeze([
    'd90a67c54245420f8d15d32008da7e32',
    'd55bc4917d744d83b43247e77f79b0f1',
    '4a36014021734437885b8286a967913c'
]);

function finiteDimension(value) {
    const dimension = Number(value);
    return Number.isFinite(dimension) && dimension > 0 ? dimension : 0;
}

function hasKnownCaptchaFingerprint(url) {
    const normalizedUrl = String(url || '').toLowerCase();
    return KNOWN_CAPTCHA_IMAGE_FINGERPRINTS.some(fingerprint => (
        normalizedUrl.includes(fingerprint)
    ));
}

function classifyProductImage({ url, width, height } = {}) {
    if (!String(url || '').trim()) {
        return { kind: 'invalid', reason: 'MISSING_URL' };
    }
    if (hasKnownCaptchaFingerprint(url)) {
        return { kind: 'captcha', reason: 'KNOWN_CAPTCHA_IMAGE' };
    }

    const normalizedWidth = finiteDimension(width);
    const normalizedHeight = finiteDimension(height);
    if (!normalizedWidth || !normalizedHeight) {
        return { kind: 'unknown', reason: 'DIMENSIONS_UNAVAILABLE' };
    }

    const aspectRatio = normalizedWidth / normalizedHeight;
    if (
        normalizedWidth >= PRODUCT_IMAGE_MIN_SIDE
        && normalizedHeight >= 160
        && aspectRatio >= CAPTCHA_IMAGE_MIN_ASPECT
        && aspectRatio <= CAPTCHA_IMAGE_MAX_ASPECT
    ) {
        return { kind: 'captcha', reason: 'PUZZLE_IMAGE_ASPECT_RATIO' };
    }
    if (
        normalizedWidth < PRODUCT_IMAGE_MIN_SIDE
        || normalizedHeight < PRODUCT_IMAGE_MIN_SIDE
        || aspectRatio < PRODUCT_IMAGE_MIN_ASPECT
        || aspectRatio > PRODUCT_IMAGE_MAX_ASPECT
    ) {
        return { kind: 'invalid', reason: 'INVALID_PRODUCT_IMAGE_DIMENSIONS' };
    }
    return { kind: 'product', reason: null };
}

module.exports = {
    PRODUCT_IMAGE_MAX_ASPECT,
    PRODUCT_IMAGE_MIN_ASPECT,
    PRODUCT_IMAGE_MIN_SIDE,
    classifyProductImage,
    hasKnownCaptchaFingerprint
};
