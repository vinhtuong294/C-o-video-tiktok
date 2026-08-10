'use strict';

const PRODUCT_UNAVAILABLE_PATTERNS = Object.freeze([
    /product not available in this country or region/i,
    /this product is not available in (?:your|this) (?:country|region)/i,
    /product is (?:currently )?unavailable/i,
    /could(?: not|n't) find (?:this|the) product/i
]);

const CAPTCHA_TEXT_PATTERNS = Object.freeze([
    /verify to continue/i,
    /security verification/i,
    /drag the slider/i,
    /drag the puzzle/i,
    /complete the puzzle/i,
    /slide to complete/i,
    /xác minh/i,
    /kéo thanh trượt/i
]);

function classifyTikTokPageState({
    pageUrl = '',
    bodyText = '',
    challengeElementVisible = false
} = {}) {
    const normalizedUrl = String(pageUrl || '').toLowerCase();
    const normalizedText = String(bodyText || '').toLowerCase();

    // TikTok's unavailable-product shell can contain generic captcha-named
    // elements. The explicit error copy is authoritative and must never open
    // the manual CAPTCHA workflow.
    if (PRODUCT_UNAVAILABLE_PATTERNS.some(pattern => pattern.test(normalizedText))) {
        return { kind: 'unavailable', reason: 'PRODUCT_UNAVAILABLE' };
    }

    if (/(?:\/captcha(?:\/|\?|$)|\/verify(?:\/|\?|$)|security-check)/i.test(normalizedUrl)) {
        return { kind: 'captcha', reason: 'CHALLENGE_URL' };
    }
    if (CAPTCHA_TEXT_PATTERNS.some(pattern => pattern.test(normalizedText))) {
        return { kind: 'captcha', reason: 'CHALLENGE_TEXT' };
    }
    if (challengeElementVisible) {
        return { kind: 'captcha', reason: 'CHALLENGE_ELEMENT' };
    }
    return { kind: 'normal', reason: 'NO_CHALLENGE' };
}

module.exports = { classifyTikTokPageState };
