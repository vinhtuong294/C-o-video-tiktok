const test = require("node:test");
const assert = require("node:assert/strict");

const { classifyProductImage } = require("./image-classifier");

test("accepts a square TikTok Shop product image", () => {
  assert.equal(
    classifyProductImage({
      url: "https://cdn.example/product.webp",
      width: 794,
      height: 794,
    }).kind,
    "product",
  );
});

test("detects the landscape puzzle dimensions returned by TikTok CAPTCHA", () => {
  const result = classifyProductImage({
    url: "https://cdn.example/challenge.jpeg",
    width: 552,
    height: 312,
  });

  assert.deepEqual(result, {
    kind: "captcha",
    reason: "PUZZLE_IMAGE_ASPECT_RATIO",
  });
});

test("detects known CAPTCHA image fingerprints even without dimensions", () => {
  assert.equal(
    classifyProductImage({
      url: "https://cdn.example/d90a67c54245420f8d15d32008da7e32.jpeg",
    }).kind,
    "captcha",
  );

  assert.equal(
    classifyProductImage({
      url: "https://cdn.example/4a36014021734437885b8286a967913c.jpeg",
    }).kind,
    "captcha",
  );
});

test("rejects small interface artwork as a product image", () => {
  assert.equal(
    classifyProductImage({
      url: "https://cdn.example/logo.png",
      width: 64,
      height: 64,
    }).kind,
    "invalid",
  );
});
