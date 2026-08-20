'use strict';

const fs = require('fs');
const path = require('path');

const USERNAME_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
const VIDEO_ID_PATTERN = /^[0-9]{8,32}$/;

class ChannelHistoryError extends Error {
    constructor(code, message = code) {
        super(message);
        this.name = 'ChannelHistoryError';
        this.code = code;
    }
}

function positiveInteger(value, fallback) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeUsername(username) {
    const normalized = String(username || '').trim().replace(/^@/, '');
    if (!USERNAME_PATTERN.test(normalized)) {
        throw new ChannelHistoryError('INVALID_CHANNEL_USERNAME');
    }
    return normalized;
}

function normalizeVideoId(videoId) {
    const normalized = String(videoId || '').trim();
    if (!VIDEO_ID_PATTERN.test(normalized)) {
        throw new ChannelHistoryError('INVALID_VIDEO_ID');
    }
    return normalized;
}

function optionalCount(value) {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0
        ? Math.trunc(parsed)
        : null;
}

function statSnapshot(video, scannedAt) {
    return {
        scannedAt,
        viewCount: optionalCount(video?.viewCount),
        likeCount: optionalCount(video?.likeCount),
        commentCount: optionalCount(video?.commentCount),
        shareCount: optionalCount(video?.shareCount)
    };
}

function countDelta(previous, current) {
    return Number.isFinite(previous) && Number.isFinite(current)
        ? current - previous
        : null;
}

function computeDelta(previous, current) {
    if (!previous) return null;
    const previousMs = Date.parse(previous.scannedAt);
    const currentMs = Date.parse(current.scannedAt);
    if (!Number.isFinite(previousMs) || !Number.isFinite(currentMs) || currentMs <= previousMs) {
        return null;
    }
    return {
        sinceScannedAt: previous.scannedAt,
        elapsedMs: currentMs - previousMs,
        viewCountDelta: countDelta(previous.viewCount, current.viewCount),
        likeCountDelta: countDelta(previous.likeCount, current.likeCount),
        commentCountDelta: countDelta(previous.commentCount, current.commentCount),
        shareCountDelta: countDelta(previous.shareCount, current.shareCount)
    };
}

function createChannelHistoryStore(options = {}) {
    const historyDir = path.resolve(
        options.historyDir || path.join(process.cwd(), 'channel-history')
    );
    const maxEntriesPerVideo = positiveInteger(options.maxEntriesPerVideo, 500);
    const writeQueue = new Map();

    const filePathFor = username => path.join(historyDir, `${username}.json`);

    async function readStore(username) {
        try {
            const raw = await fs.promises.readFile(filePathFor(username), 'utf8');
            const parsed = JSON.parse(raw);
            return (parsed && typeof parsed === 'object' && parsed.videos && typeof parsed.videos === 'object')
                ? parsed
                : { videos: {} };
        } catch (_error) {
            return { videos: {} };
        }
    }

    async function writeStore(username, store) {
        await fs.promises.mkdir(historyDir, { recursive: true });
        const filePath = filePathFor(username);
        const temporaryPath = `${filePath}.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`;
        await fs.promises.writeFile(temporaryPath, JSON.stringify(store), 'utf8');
        await fs.promises.rename(temporaryPath, filePath);
    }

    function withUsernameQueue(username, task) {
        const tail = writeQueue.get(username) || Promise.resolve();
        const job = tail.then(task, task);
        const settled = job.catch(() => {});
        writeQueue.set(username, settled);
        settled.finally(() => {
            if (writeQueue.get(username) === settled) writeQueue.delete(username);
        });
        return job;
    }

    async function recordSnapshot({ username, videos, scannedAt }) {
        const normalizedUsername = normalizeUsername(username);
        const scannedAtIso = new Date(scannedAt || Date.now()).toISOString();

        return withUsernameQueue(normalizedUsername, async () => {
            const store = await readStore(normalizedUsername);
            const results = {};

            for (const video of Array.isArray(videos) ? videos : []) {
                if (!video || !VIDEO_ID_PATTERN.test(String(video.videoId || ''))) continue;
                const videoId = String(video.videoId);
                const entry = store.videos[videoId] && Array.isArray(store.videos[videoId].history)
                    ? store.videos[videoId]
                    : { history: [] };
                const previous = entry.history[entry.history.length - 1] || null;
                const current = statSnapshot(video, scannedAtIso);
                if (current.viewCount === null) continue;

                results[videoId] = {
                    firstScannedAt: entry.history[0] ? entry.history[0].scannedAt : scannedAtIso,
                    previousScannedAt: previous ? previous.scannedAt : null,
                    delta: computeDelta(previous, current)
                };

                entry.history.push(current);
                if (entry.history.length > maxEntriesPerVideo) {
                    entry.history.splice(0, entry.history.length - maxEntriesPerVideo);
                }
                store.videos[videoId] = entry;
            }

            store.lastScannedAt = scannedAtIso;
            await writeStore(normalizedUsername, store);
            return results;
        });
    }

    async function getHistory(username, videoId) {
        const normalizedUsername = normalizeUsername(username);
        const normalizedVideoId = normalizeVideoId(videoId);
        const store = await readStore(normalizedUsername);
        const entry = store.videos[normalizedVideoId];
        return entry && Array.isArray(entry.history) ? entry.history : [];
    }

    // Lets a caller skip a channel that was scraped moments ago. Files written
    // before this field existed simply report null, so no migration is needed.
    async function getLastScannedAt(username) {
        const store = await readStore(normalizeUsername(username));
        const stamp = Date.parse(store.lastScannedAt);
        return Number.isFinite(stamp) ? new Date(stamp).toISOString() : null;
    }

    return { recordSnapshot, getHistory, getLastScannedAt };
}

module.exports = {
    ChannelHistoryError,
    computeDelta,
    createChannelHistoryStore,
    normalizeUsername,
    normalizeVideoId
};
