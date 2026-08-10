'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    collectChannelPayloadItems,
    findProductDetails,
    mergeChannelVideos,
    normalizeChannelHandle,
    normalizeChannelVideo,
    parseCompactNumber
} = require('./tiktok-channel-parser');

test('normalizes safe TikTok handles and rejects target-like input', () => {
    assert.equal(normalizeChannelHandle('@jennifer.lynn.sal'), 'jennifer.lynn.sal');
    assert.throws(() => normalizeChannelHandle('https://example.com'), /INVALID_CHANNEL_USERNAME/);
    assert.throws(() => normalizeChannelHandle('../admin'), /INVALID_CHANNEL_USERNAME/);
});

test('parses compact public counters', () => {
    assert.equal(parseCompactNumber('1.2K'), 1200);
    assert.equal(parseCompactNumber('3,456'), 3456);
    assert.equal(parseCompactNumber('2M'), 2_000_000);
    assert.equal(parseCompactNumber('0'), 0);
    assert.equal(parseCompactNumber('bad'), null);
    assert.equal(parseCompactNumber(''), null);
    assert.equal(parseCompactNumber(undefined), null);
});

test('normalizes profile item payloads and commerce signals', () => {
    const item = normalizeChannelVideo({
        id: '7659674886201281805',
        desc: 'Comfort Colors #tiktokshop',
        createTime: 1785400000,
        author: { uniqueId: 'jennifer.lynn.sal' },
        video: { cover: 'https://p16.example/cover.jpeg' },
        stats: {
            playCount: 12000,
            diggCount: 900,
            commentCount: 30,
            shareCount: 15
        }
    });

    assert.equal(item.videoId, '7659674886201281805');
    assert.equal(item.viewCount, 12000);
    assert.equal(item.likeCount, 900);
    assert.equal(item.sellSignal, true);
    assert.match(item.canonicalUrl, /jennifer\.lynn\.sal\/video\/7659674886201281805/);
});

test('extracts product id, name, and link from nested shopping anchors', () => {
    const productId = '1732479416426860940';
    const anchors = [{
        anchorInfo: {
            anchorName: 'Comfort Colors Teacher Shirt',
            anchorType: 35,
            schema: `aweme://ec/pdp?product_id=${productId}`,
            anchorExtra: JSON.stringify({
                id: productId,
                product_name: 'Comfort Colors Teacher Shirt'
            })
        }
    }];

    const details = findProductDetails({ anchors });
    const video = normalizeChannelVideo({
        id: '7659674886201281805',
        desc: 'Teacher gift',
        anchors
    }, 'creator');

    assert.deepEqual(details, {
        productId,
        productName: 'Comfort Colors Teacher Shirt',
        productUrl: `https://shop.tiktok.com/us/pdp/${productId}`
    });
    assert.equal(video.productId, productId);
    assert.equal(video.productName, 'Comfort Colors Teacher Shirt');
    assert.equal(video.productUrl, `https://shop.tiktok.com/us/pdp/${productId}`);
    assert.equal(video.sellSignal, true);
});

test('prefers exact product id from a shop URL over an unsafe numeric id', () => {
    const exactProductId = '1732525234758848871';
    const roundedProductId = Number(exactProductId);

    assert.equal(String(roundedProductId), '1732525234758848800');

    const details = findProductDetails({
        productId: roundedProductId,
        anchors: [{
            anchorInfo: {
                anchorType: 35,
                url: `https://www.tiktok.com/shop/pdp/${exactProductId}?source=anchor`
            }
        }]
    });

    assert.equal(details.productId, exactProductId);
    assert.equal(
        details.productUrl,
        `https://www.tiktok.com/shop/pdp/${exactProductId}?source=anchor`
    );
});

test('collects nested item lists and merges richer duplicate rows', () => {
    const videoId = '7659674886201281805';
    const payload = {
        data: {
            itemList: [{
                id: videoId,
                desc: 'First title',
                createTime: 1785400000,
                stats: { playCount: 100 }
            }]
        }
    };
    const nested = collectChannelPayloadItems(payload);
    const merged = mergeChannelVideos([
        ...nested,
        {
            videoId,
            username: 'orcas.aff',
            thumbnailUrl: 'https://p16.example/cover.jpeg',
            stats: { playCount: 200, diggCount: 20 }
        }
    ], 'orcas.aff', 12);

    assert.equal(merged.length, 1);
    assert.equal(merged[0].viewCount, 200);
    assert.equal(merged[0].likeCount, 20);
    assert.equal(merged[0].title, 'First title');
    assert.equal(merged[0].thumbnailUrl, 'https://p16.example/cover.jpeg');
});

test('keeps missing counters null while preserving a valid duplicate counter', () => {
    const videoId = '7659674886201281805';
    const missing = normalizeChannelVideo({ id: videoId }, 'orcas.aff');
    const mergedMissing = mergeChannelVideos([
        { id: videoId },
        { videoId, title: 'Metadata only' }
    ], 'orcas.aff', 12);
    const mergedValid = mergeChannelVideos([
        { id: videoId },
        { videoId, stats: { playCount: 321 } }
    ], 'orcas.aff', 12);

    assert.equal(missing.viewCount, null);
    assert.equal(missing.likeCount, null);
    assert.equal(mergedMissing[0].viewCount, null);
    assert.equal(mergedValid[0].viewCount, 321);
});

test('keeps more than 24 videos for a bounded channel backfill', () => {
    const items = Array.from({ length: 80 }, (_value, index) => ({
        id: String(7659674886201281000n + BigInt(index)),
        desc: `Video ${index}`,
        createTime: 1785400000 - index,
        author: { uniqueId: 'orcas.aff' },
        video: { cover: `https://p16.example/${index}.jpeg` },
        stats: { playCount: 1000 - index }
    }));

    const merged = mergeChannelVideos(items, 'orcas.aff', 80);

    assert.equal(merged.length, 80);
    assert.equal(merged[0].title, 'Video 0');
    assert.equal(merged[79].title, 'Video 79');
});
