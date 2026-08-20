"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyTikTokPageState } = require("./tiktok-page-state");

test("does not classify an unavailable product shell as CAPTCHA", () => {
  const result = classifyTikTokPageState({
    pageUrl: "https://shop.tiktok.com/us/pdp/1732514636377920300",
    bodyText:
      "Product not available in this country or region\nConnect to the internet and try again.",
    challengeElementVisible: true,
  });

  assert.deepEqual(result, {
    kind: "unavailable",
    reason: "PRODUCT_UNAVAILABLE",
  });
});

test("classifies real challenge text and URLs as CAPTCHA", () => {
  assert.equal(
    classifyTikTokPageState({
      bodyText: "Drag the puzzle to complete verification",
    }).kind,
    "captcha",
  );
  assert.equal(
    classifyTikTokPageState({
      pageUrl: "https://www.tiktok.com/verify?lang=en",
    }).kind,
    "captcha",
  );
});

test("keeps a normal product page out of the CAPTCHA workflow", () => {
  assert.deepEqual(
    classifyTikTokPageState({
      bodyText: "Comfort Colors Vintage Witchy Iced Coffee Shirt",
    }),
    {
      kind: "normal",
      reason: "NO_CHALLENGE",
    },
  );
});
