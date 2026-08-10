'use strict';

const HANDLE_PATTERN = /^[A-Za-z0-9._]{2,64}$/;
const VIDEO_ID_PATTERN = /^[0-9]{8,32}$/;
const PRODUCT_ID_PATTERN = /^[0-9]{8,32}$/;
const PRODUCT_CONTEXT_PATTERN = /(?:product|commerce|e-?commerce|shopping|tiktok\s*shop|shop[_\s-]*anchor|(?:^|[\/_.])pdp(?:$|[\/_.?])|ec[\/_.-]*pdp|anchortype["'\s:=]*35)/i;
const PRODUCT_URL_ID_PATTERNS = [
    /\/pdp\/([0-9]{8,32})(?:[/?#]|$)/i,
    /[?&#](?:product_id|productId)=([0-9]{8,32})(?:[&#]|$)/i,
    /(?:product_id|productId)(?:%3D|["'\s:=])+([0-9]{8,32})/i
];

function normalizeChannelHandle(value) {
    const handle = String(value || '').trim().replace(/^@/, '');
    if (!HANDLE_PATTERN.test(handle)) {
        throw new TypeError('INVALID_CHANNEL_USERNAME');
    }
    return handle;
}

function parseCompactNumber(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
    }

    const text = String(value ?? '')
        .trim()
        .replace(/,/g, '')
        .replace(/\s+/g, '')
        .toUpperCase();
    if (!text) return null;

    const match = text.match(/^([0-9]+(?:\.[0-9]+)?)([KMB])?$/);
    if (!match) {
        const numeric = Number(text);
        return Number.isFinite(numeric) ? Math.max(0, Math.round(numeric)) : null;
    }

    const multiplier = {
        K: 1_000,
        M: 1_000_000,
        B: 1_000_000_000
    }[match[2]] || 1;
    return Math.max(0, Math.round(Number(match[1]) * multiplier));
}

function firstText(...values) {
    for (const value of values) {
        const text = String(value || '').trim();
        if (text) return text;
    }
    return '';
}

function firstUrl(...values) {
    for (const value of values.flat(Infinity)) {
        const text = String(value || '').trim();
        if (/^https?:\/\//i.test(text)) return text;
    }
    return '';
}

function normalizePostedAt(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'string' && !/^[0-9]+(?:\.[0-9]+)?$/.test(value.trim())) {
        const parsed = new Date(value);
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }

    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    const milliseconds = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    const parsed = new Date(milliseconds);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function normalizeObjectKey(value) {
    return String(value || '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

function extractProductIdFromText(value) {
    const text = String(value || '').trim();
    if (!text) return null;
    const candidates = [text];
    if (text.includes('%')) {
        try {
            candidates.push(decodeURIComponent(text));
        } catch (_error) {
            // Keep the original string when malformed escaping is present.
        }
    }
    for (const candidate of candidates) {
        for (const pattern of PRODUCT_URL_ID_PATTERNS) {
            const match = candidate.match(pattern);
            if (match) return match[1];
        }
    }
    return null;
}

function findProductDetails(item) {
    const source = item && typeof item === 'object' ? item : {};
    const seen = new Set();
    let visitedNodes = 0;
    let bestId = { value: null, score: -1 };
    let bestName = { value: null, score: -1 };
    let bestUrl = { value: null, score: -1 };

    const considerId = (value, score) => {
        // TikTok product IDs exceed JavaScript's safe integer range. A JSON
        // number has already lost its trailing digits by the time it reaches
        // this parser, so only trust a numeric ID when it is still exact.
        // Exact 19-digit IDs are recovered from string fields and shop URLs.
        if (typeof value === 'number' && !Number.isSafeInteger(value)) return;
        const text = String(value || '').trim();
        if (PRODUCT_ID_PATTERN.test(text) && score > bestId.score) {
            bestId = { value: text, score };
        }
    };
    const considerName = (value, score) => {
        const text = String(value || '').trim();
        if (
            text
            && text.length <= 2000
            && !PRODUCT_ID_PATTERN.test(text)
            && !/^https?:\/\//i.test(text)
            && !/^[{[]/.test(text)
            && score > bestName.score
        ) {
            bestName = { value: text, score };
        }
    };
    const considerText = (value, score) => {
        const text = String(value || '').trim();
        const productId = extractProductIdFromText(text);
        if (productId) considerId(productId, score);
        if (/^https?:\/\//i.test(text) && productId && score > bestUrl.score) {
            bestUrl = { value: text, score };
        }
    };

    const directIds = [
        source.productId,
        source.product_id,
        source.product?.id,
        source.product?.productId,
        source.product?.product_id,
        source.commerceInfo?.productId,
        source.commerceInfo?.product_id,
        source.commerceInfo?.product?.id,
        source.commerceInfo?.product?.productId,
        source.commerce?.productId,
        source.commerce?.product_id,
        source.commerce?.product?.id,
        source.anchorInfo?.productId,
        source.anchorInfo?.product_id
    ];
    directIds.forEach(value => considerId(value, 120));
    [
        source.productName,
        source.product_name,
        source.product?.name,
        source.product?.title,
        source.commerceInfo?.productName,
        source.commerceInfo?.product_name,
        source.commerceInfo?.product?.name,
        source.commerceInfo?.product?.title
    ].forEach(value => considerName(value, 120));

    const walk = (value, path = [], inheritedProductContext = false, depth = 0) => {
        if (
            value === null
            || value === undefined
            || depth > 12
            || visitedNodes >= 8000
        ) return;

        if (typeof value === 'string') {
            considerText(value, inheritedProductContext ? 100 : 45);
            const trimmed = value.trim();
            if (
                trimmed.length <= 100_000
                && /^[{[]/.test(trimmed)
                && /(?:product|commerce|shop|anchor|pdp|product_id|productId)/i.test(trimmed)
            ) {
                try {
                    walk(JSON.parse(trimmed), [...path, 'json'], inheritedProductContext, depth + 1);
                } catch (_error) {
                    // Embedded anchor metadata is not always valid JSON.
                }
            }
            return;
        }
        if (typeof value !== 'object') return;
        if (seen.has(value)) return;
        seen.add(value);
        visitedNodes += 1;

        if (Array.isArray(value)) {
            for (const child of value) {
                walk(child, path, inheritedProductContext, depth + 1);
            }
            return;
        }

        const scalarContext = Object.entries(value)
            .filter(([, child]) => ['string', 'number', 'boolean'].includes(typeof child))
            .slice(0, 40)
            .map(([key, child]) => `${key}:${String(child).slice(0, 500)}`)
            .join(' ');
        const pathText = path.join('.');
        const productContext = inheritedProductContext
            || PRODUCT_CONTEXT_PATTERN.test(`${pathText} ${scalarContext}`);

        for (const [rawKey, child] of Object.entries(value)) {
            const key = normalizeObjectKey(rawKey);
            const childPath = [...path, rawKey];
            if (typeof child === 'string' || typeof child === 'number') {
                const text = String(child || '').trim();
                if (['productid', 'productidstr', 'productidentifier'].includes(key)) {
                    considerId(child, 130);
                } else if (
                    productContext
                    && ['id', 'itemid', 'anchorid', 'skuitemid'].includes(key)
                ) {
                    considerId(child, key === 'anchorid' ? 85 : 95);
                }

                if (['productname', 'producttitle', 'productdisplayname'].includes(key)) {
                    considerName(text, 130);
                } else if (productContext && key === 'anchorname') {
                    considerName(text, 105);
                } else if (
                    productContext
                    && ['name', 'title', 'itemname', 'itemtitle'].includes(key)
                ) {
                    considerName(text, 90);
                }
                considerText(text, productContext ? 110 : 45);
            }
            walk(child, childPath, productContext, depth + 1);
        }
    };

    const roots = [
        ['product', source.product],
        ['products', source.products],
        ['commerceInfo', source.commerceInfo],
        ['commerce', source.commerce],
        ['anchors', source.anchors],
        ['anchorInfo', source.anchorInfo],
        ['contents', source.contents]
    ];
    for (const [rootName, value] of roots) {
        if (value !== null && value !== undefined) {
            walk(value, [rootName], PRODUCT_CONTEXT_PATTERN.test(rootName), 0);
        }
    }

    const productId = bestId.value;
    return {
        productId,
        productName: bestName.value,
        productUrl: bestUrl.value
            || (productId ? `https://shop.tiktok.com/us/pdp/${productId}` : null)
    };
}

function looksLikeSellingVideo(item, title, productId) {
    if (productId || item?.isAd || item?.isECVideo || item?.isCommerce) return true;

    const commerce = item?.commerceInfo || item?.commerce;
    if (commerce && typeof commerce === 'object' && Object.keys(commerce).length > 0) {
        return true;
    }

    const searchable = [
        title,
        item?.anchors,
        item?.anchorInfo,
        item?.contents,
        item?.diversificationLabels
    ].map((value) => {
        if (typeof value === 'string') return value;
        try {
            return JSON.stringify(value || '');
        } catch (_error) {
            return '';
        }
    }).join(' ').toLowerCase();

    return [
        'tiktok shop',
        'tiktokshop',
        'shop now',
        'product_anchor',
        'e-commerce',
        'ecommerce',
        'product link'
    ].some((signal) => searchable.includes(signal));
}

function normalizeChannelVideo(item, fallbackUsername = '') {
    if (!item || typeof item !== 'object') return null;
    const source = item.itemStruct && typeof item.itemStruct === 'object'
        ? item.itemStruct
        : item;
    const video = source.video && typeof source.video === 'object' ? source.video : {};
    const stats = source.statsV2 || source.stats || {};
    const videoId = firstText(
        source.id,
        source.videoId,
        source.video_id,
        video.id
    );
    if (!VIDEO_ID_PATTERN.test(videoId)) return null;

    let username = firstText(
        source.author?.uniqueId,
        source.author?.unique_id,
        source.username,
        fallbackUsername
    ).replace(/^@/, '');
    if (!HANDLE_PATTERN.test(username)) username = fallbackUsername;

    const title = firstText(source.desc, source.title, source.video_info);
    const product = findProductDetails(source);
    const productId = product.productId;
    const postedAt = normalizePostedAt(
        source.createTime ?? source.create_time ?? source.postedAt
    );
    const canonicalUrl = firstUrl(
        source.canonicalUrl,
        source.canonical_url,
        username ? `https://www.tiktok.com/@${username}/video/${videoId}` : ''
    );

    return {
        videoId,
        username,
        title,
        thumbnailUrl: firstUrl(
            source.thumbnailUrl,
            source.thumbnail_url,
            video.cover,
            video.originCover,
            video.dynamicCover,
            video.coverUrlList,
            video.originCoverUrlList,
            video.dynamicCoverUrlList
        ) || null,
        canonicalUrl: canonicalUrl || null,
        postedAt,
        viewCount: parseCompactNumber(
            stats.playCount ?? stats.play_count ?? source.viewCount ?? source.view_count
        ),
        likeCount: parseCompactNumber(
            stats.diggCount ?? stats.likeCount ?? stats.like_count ?? source.likeCount
        ),
        commentCount: parseCompactNumber(
            stats.commentCount ?? stats.comment_count ?? source.commentCount
        ),
        shareCount: parseCompactNumber(
            stats.shareCount ?? stats.share_count ?? source.shareCount
        ),
        productId,
        productName: product.productName,
        productUrl: product.productUrl,
        sellSignal: looksLikeSellingVideo(source, title, productId)
    };
}

function collectChannelPayloadItems(payload, maxItems = 100) {
    const output = [];
    const visited = new Set();
    let visitedNodes = 0;

    function walk(value, depth) {
        if (
            output.length >= maxItems
            || depth > 12
            || visitedNodes >= 30_000
            || value === null
            || typeof value !== 'object'
        ) return;
        if (visited.has(value)) return;
        visited.add(value);
        visitedNodes += 1;

        if (Array.isArray(value)) {
            for (const item of value) walk(item, depth + 1);
            return;
        }

        const candidate = normalizeChannelVideo(value);
        if (candidate) output.push(value);

        for (const child of Object.values(value)) {
            walk(child, depth + 1);
            if (output.length >= maxItems) break;
        }
    }

    walk(payload, 0);
    return output;
}

function mergeChannelVideos(items, fallbackUsername = '', limit = 12) {
    const normalizedLimit = Number.parseInt(limit, 10);
    const safeLimit = Number.isFinite(normalizedLimit)
        ? Math.max(1, Math.min(normalizedLimit, 5000))
        : 12;
    const merged = new Map();
    for (const rawItem of items || []) {
        const item = normalizeChannelVideo(rawItem, fallbackUsername);
        if (!item) continue;

        const previous = merged.get(item.videoId);
        if (!previous) {
            merged.set(item.videoId, item);
            continue;
        }

        merged.set(item.videoId, {
            ...previous,
            ...item,
            title: item.title || previous.title,
            thumbnailUrl: item.thumbnailUrl || previous.thumbnailUrl,
            canonicalUrl: item.canonicalUrl || previous.canonicalUrl,
            postedAt: item.postedAt || previous.postedAt,
            viewCount: maxDefinedCount(previous.viewCount, item.viewCount),
            likeCount: maxDefinedCount(previous.likeCount, item.likeCount),
            commentCount: maxDefinedCount(previous.commentCount, item.commentCount),
            shareCount: maxDefinedCount(previous.shareCount, item.shareCount),
            productId: item.productId || previous.productId,
            productName: item.productName || previous.productName,
            productUrl: item.productUrl || previous.productUrl,
            sellSignal: Boolean(previous.sellSignal || item.sellSignal)
        });
    }

    return [...merged.values()]
        .sort((left, right) => {
            const leftTime = Date.parse(left.postedAt || '') || 0;
            const rightTime = Date.parse(right.postedAt || '') || 0;
            if (rightTime !== leftTime) return rightTime - leftTime;
            return right.videoId.localeCompare(left.videoId);
        })
        .slice(0, safeLimit);
}

function maxDefinedCount(...values) {
    const valid = values.filter(value => Number.isFinite(value) && value >= 0);
    return valid.length > 0 ? Math.max(...valid) : null;
}

module.exports = {
    collectChannelPayloadItems,
    findProductDetails,
    mergeChannelVideos,
    normalizeChannelHandle,
    normalizeChannelVideo,
    parseCompactNumber
};
