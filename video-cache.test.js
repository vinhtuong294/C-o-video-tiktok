const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    classifyDownloaderFailure,
    createSerialDownloadScheduler,
    createVideoCache,
    normalizeVideoIdentity,
    parseByteRange,
    VideoCacheError
} = require('./video-cache');

test('normalizes a safe TikTok video identity', () => {
    assert.deepEqual(normalizeVideoIdentity('@creator.name', '7659572980258721038'), {
        username: 'creator.name',
        videoId: '7659572980258721038'
    });
});

test('rejects unsafe video identities', () => {
    assert.throws(
        () => normalizeVideoIdentity('../creator', '7659572980258721038'),
        error => error instanceof VideoCacheError && error.code === 'INVALID_USERNAME'
    );
    assert.throws(
        () => normalizeVideoIdentity('creator', '../../etc/passwd'),
        error => error instanceof VideoCacheError && error.code === 'INVALID_VIDEO_ID'
    );
});

test('parses standard, open-ended, and suffix byte ranges', () => {
    assert.deepEqual(parseByteRange('bytes=0-1023', 5000), { start: 0, end: 1023 });
    assert.deepEqual(parseByteRange('bytes=4096-', 5000), { start: 4096, end: 4999 });
    assert.deepEqual(parseByteRange('bytes=-500', 5000), { start: 4500, end: 4999 });
});

test('rejects invalid and unsatisfiable byte ranges', () => {
    assert.deepEqual(parseByteRange('bytes=5000-', 5000), { invalid: true });
    assert.deepEqual(parseByteRange('bytes=1-2,4-5', 5000), { invalid: true });
    assert.deepEqual(parseByteRange('not-a-range', 5000), { invalid: true });
});

test('classifies downloader blocks without exposing downloader output', () => {
    assert.equal(classifyDownloaderFailure('ERROR: HTTP Error 407: Proxy Authentication Required'), 'PROXY_AUTH_FAILED');
    assert.equal(classifyDownloaderFailure('ERROR: HTTP Error 403: Forbidden'), 'VIDEO_SOURCE_BLOCKED');
    assert.equal(classifyDownloaderFailure('ERROR: HTTP Error 429: Too Many Requests'), 'VIDEO_SOURCE_RATE_LIMITED');
    assert.equal(classifyDownloaderFailure('Security check: complete the puzzle'), 'CAPTCHA_DETECTED');
    assert.equal(classifyDownloaderFailure('network disconnected'), 'VIDEO_DOWNLOAD_FAILED');
});

test('serial scheduler runs one task at a time and delays between tasks', async () => {
    let clock = 1000;
    let active = 0;
    const waits = [];
    const events = [];
    const scheduler = createSerialDownloadScheduler({
        minDelayMs: 3000,
        maxDelayMs: 5000,
        random: () => 0,
        now: () => clock,
        sleep: async (delayMs) => {
            waits.push(delayMs);
            clock += delayMs;
        }
    });
    const task = name => scheduler.schedule(async () => {
        active += 1;
        assert.equal(active, 1);
        events.push(`start:${name}`);
        clock += 10;
        events.push(`end:${name}`);
        active -= 1;
        return name;
    });

    assert.deepEqual(await Promise.all([task('one'), task('two'), task('three')]), [
        'one',
        'two',
        'three'
    ]);
    assert.deepEqual(events, [
        'start:one', 'end:one',
        'start:two', 'end:two',
        'start:three', 'end:three'
    ]);
    assert.deepEqual(waits, [3000, 3000]);
});

test('serial scheduler halts queued tasks after a blocking response', async () => {
    let secondTaskRan = false;
    const scheduler = createSerialDownloadScheduler({
        minDelayMs: 0,
        maxDelayMs: 0,
        sleep: async () => {}
    });
    const blocked = scheduler.schedule(async () => {
        throw new VideoCacheError('VIDEO_SOURCE_BLOCKED');
    });
    const queued = scheduler.schedule(async () => {
        secondTaskRan = true;
    });

    await assert.rejects(blocked, error => error.code === 'VIDEO_SOURCE_BLOCKED');
    await assert.rejects(queued, error => error.code === 'VIDEO_SOURCE_BLOCKED');
    assert.equal(secondTaskRan, false);
    assert.equal(scheduler.getStatus().blocked, true);
});

test('prefetch queue warms at most three videos sequentially and reuses cache', async (t) => {
    const cacheDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orcas-video-cache-'));
    t.after(() => fs.promises.rm(cacheDir, { recursive: true, force: true }));
    const downloads = [];
    const waits = [];
    let clock = 1000;
    const cache = createVideoCache({
        cacheDir,
        minDownloadDelayMs: 3000,
        maxDownloadDelayMs: 3000,
        now: () => clock,
        sleep: async delayMs => {
            waits.push(delayMs);
            clock += delayMs;
        },
        downloadVideo: async identity => {
            downloads.push(identity.videoId);
            clock += 10;
            const destination = path.join(cacheDir, `${identity.videoId}.mp4`);
            await fs.promises.writeFile(destination, Buffer.from('video'));
            return destination;
        }
    });
    const items = [
        { username: 'creator', videoId: '7659572980258721038' },
        { username: 'creator', videoId: '7662401212033142029' },
        { username: 'creator', videoId: '7662555040200117535' }
    ];

    const accepted = await cache.enqueuePrefetch(items);
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.items.filter(item => item.status === 'queued').length, 3);

    while (cache.getPrefetchStatus().active) {
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(downloads, items.map(item => item.videoId));
    assert.deepEqual(waits, [3000, 3000]);

    const cached = await cache.enqueuePrefetch([items[0]]);
    assert.equal(cached.items[0].status, 'cached');
    assert.equal(downloads.length, 3);
});
