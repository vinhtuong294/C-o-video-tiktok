const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const VIDEO_ID_PATTERN = /^\d{10,30}$/;
const TIKTOK_USERNAME_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
const RANGE_PATTERN = /^bytes=(\d*)-(\d*)$/i;
const BLOCKING_DOWNLOAD_CODES = new Set([
    'CAPTCHA_DETECTED',
    'PROXY_NOT_CONFIGURED',
    'PROXY_AUTH_FAILED',
    'VIDEO_SOURCE_BLOCKED',
    'VIDEO_SOURCE_RATE_LIMITED'
]);

class VideoCacheError extends Error {
    constructor(code, message = code) {
        super(message);
        this.name = 'VideoCacheError';
        this.code = code;
    }
}

function positiveInteger(value, fallback) {
    const parsed = Number.parseInt(String(value || ''), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value, fallback) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function classifyDownloaderFailure(stderr) {
    const message = String(stderr || '').toLowerCase();
    if (/(?:http error 407|proxy authentication required|invalid proxy credentials)/i.test(message)) {
        return 'PROXY_AUTH_FAILED';
    }
    if (/(?:captcha|verify to continue|security check|complete the puzzle)/i.test(message)) {
        return 'CAPTCHA_DETECTED';
    }
    if (/(?:http error 429|too many requests|rate limit)/i.test(message)) {
        return 'VIDEO_SOURCE_RATE_LIMITED';
    }
    if (/(?:http error 403|forbidden|access denied|login required|sign in to confirm)/i.test(message)) {
        return 'VIDEO_SOURCE_BLOCKED';
    }
    return 'VIDEO_DOWNLOAD_FAILED';
}

function createSerialDownloadScheduler(options = {}) {
    const minDelayMs = nonNegativeInteger(options.minDelayMs, 3000);
    const maxDelayMs = Math.max(
        minDelayMs,
        nonNegativeInteger(options.maxDelayMs, 5000)
    );
    const random = typeof options.random === 'function' ? options.random : Math.random;
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const sleep = typeof options.sleep === 'function'
        ? options.sleep
        : delayMs => new Promise(resolve => setTimeout(resolve, delayMs));
    const shouldStop = typeof options.shouldStop === 'function'
        ? options.shouldStop
        : () => '';

    let tail = Promise.resolve();
    let pending = 0;
    let active = false;
    let blockedReason = '';
    let nextStartAt = 0;
    let lastCompletedAt = 0;

    const randomDelay = () => {
        if (maxDelayMs <= minDelayMs) return minDelayMs;
        const ratio = Math.max(0, Math.min(0.999999, Number(random()) || 0));
        return minDelayMs + Math.floor(ratio * (maxDelayMs - minDelayMs + 1));
    };

    const currentBlockReason = () => (
        blockedReason || String(shouldStop() || '').trim()
    );

    function schedule(task) {
        if (typeof task !== 'function') {
            return Promise.reject(new TypeError('task must be a function'));
        }

        pending += 1;
        const run = async () => {
            pending -= 1;
            let stopReason = currentBlockReason();
            if (stopReason) throw new VideoCacheError(stopReason);

            const waitMs = Math.max(0, nextStartAt - now());
            if (waitMs > 0) await sleep(waitMs);

            stopReason = currentBlockReason();
            if (stopReason) throw new VideoCacheError(stopReason);

            active = true;
            try {
                return await task();
            } catch (error) {
                const code = error instanceof VideoCacheError
                    ? error.code
                    : 'VIDEO_DOWNLOAD_FAILED';
                if (BLOCKING_DOWNLOAD_CODES.has(code)) blockedReason = code;
                throw error;
            } finally {
                active = false;
                lastCompletedAt = now();
                nextStartAt = lastCompletedAt + randomDelay();
            }
        };

        const job = tail.then(run);
        tail = job.catch(() => {});
        return job;
    }

    function getStatus() {
        const externalBlock = String(shouldStop() || '').trim();
        return {
            active,
            queued: pending,
            blocked: Boolean(blockedReason || externalBlock),
            blockedReason: blockedReason || externalBlock || null,
            nextStartAt: nextStartAt || null,
            lastCompletedAt: lastCompletedAt || null
        };
    }

    function resetHalt() {
        blockedReason = '';
    }

    return { schedule, getStatus, resetHalt };
}

function normalizeVideoIdentity(username, videoId) {
    const normalizedUsername = String(username || '').trim().replace(/^@/, '');
    const normalizedVideoId = String(videoId || '').trim();
    if (!TIKTOK_USERNAME_PATTERN.test(normalizedUsername)) {
        throw new VideoCacheError('INVALID_USERNAME');
    }
    if (!VIDEO_ID_PATTERN.test(normalizedVideoId)) {
        throw new VideoCacheError('INVALID_VIDEO_ID');
    }
    return { username: normalizedUsername, videoId: normalizedVideoId };
}

function parseByteRange(value, size) {
    if (!value) return null;
    const match = String(value).trim().match(RANGE_PATTERN);
    if (!match || (!match[1] && !match[2])) return { invalid: true };

    let start;
    let end;
    if (!match[1]) {
        const suffixLength = Number.parseInt(match[2], 10);
        if (!Number.isFinite(suffixLength) || suffixLength <= 0) return { invalid: true };
        start = Math.max(0, size - suffixLength);
        end = size - 1;
    } else {
        start = Number.parseInt(match[1], 10);
        end = match[2] ? Number.parseInt(match[2], 10) : size - 1;
    }

    if (
        !Number.isFinite(start)
        || !Number.isFinite(end)
        || start < 0
        || start >= size
        || end < start
    ) return { invalid: true };
    return { start, end: Math.min(end, size - 1) };
}

function authenticatedProxyUrl(proxy) {
    if (!proxy?.host || !proxy?.port) return '';
    const url = new URL(`http://${proxy.host}:${proxy.port}`);
    if (proxy.username) url.username = proxy.username;
    if (proxy.password) url.password = proxy.password;
    return url.toString();
}

async function safeUnlink(filePath) {
    await fs.promises.unlink(filePath).catch(() => {});
}

function createVideoCache(options = {}) {
    const cacheDir = path.resolve(options.cacheDir || path.join(process.cwd(), 'video-cache'));
    const maxCacheBytes = positiveInteger(options.maxCacheBytes, 2 * 1024 * 1024 * 1024);
    const maxCacheFiles = positiveInteger(options.maxCacheFiles, 100);
    const maxVideoBytes = positiveInteger(options.maxVideoBytes, 200 * 1024 * 1024);
    const downloadTimeoutMs = positiveInteger(options.downloadTimeoutMs, 120000);
    const ytDlpPath = String(options.ytDlpPath || 'yt-dlp').trim();
    const proxyUrl = authenticatedProxyUrl(options.proxy);
    const downloadJobs = new Map();
    const maxPrefetchItems = positiveInteger(options.maxPrefetchItems, 3);
    const downloadScheduler = createSerialDownloadScheduler({
        minDelayMs: options.minDownloadDelayMs,
        maxDelayMs: options.maxDownloadDelayMs,
        random: options.random,
        now: options.now,
        sleep: options.sleep,
        shouldStop: options.shouldStop
    });
    const prefetchQueue = [];
    const prefetchIds = new Set();
    let prefetchWorker = null;
    let activePrefetchVideoId = null;
    let prefetchCompleted = 0;
    let prefetchFailed = 0;
    let lastPrefetchError = null;

    const finalPath = videoId => path.join(cacheDir, `${videoId}.mp4`);

    async function validCachedFile(videoId) {
        const filePath = finalPath(videoId);
        try {
            const stat = await fs.promises.stat(filePath);
            if (!stat.isFile() || stat.size <= 0 || stat.size > maxVideoBytes) {
                await safeUnlink(filePath);
                return null;
            }
            const now = new Date();
            await fs.promises.utimes(filePath, now, now).catch(() => {});
            return filePath;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            return null;
        }
    }

    async function cleanTemporaryFiles(prefix) {
        const entries = await fs.promises.readdir(cacheDir).catch(() => []);
        await Promise.all(entries
            .filter(name => name.startsWith(prefix))
            .map(name => safeUnlink(path.join(cacheDir, name))));
    }

    async function pruneCache(protectedPath = '') {
        const entries = await fs.promises.readdir(cacheDir, { withFileTypes: true }).catch(() => []);
        const files = [];
        for (const entry of entries) {
            if (!entry.isFile() || !VIDEO_ID_PATTERN.test(path.basename(entry.name, '.mp4'))) continue;
            const filePath = path.join(cacheDir, entry.name);
            const stat = await fs.promises.stat(filePath).catch(() => null);
            if (stat) files.push({ filePath, size: stat.size, mtimeMs: stat.mtimeMs });
        }
        files.sort((left, right) => left.mtimeMs - right.mtimeMs);
        let totalBytes = files.reduce((sum, file) => sum + file.size, 0);
        let totalFiles = files.length;
        for (const file of files) {
            if (totalFiles <= maxCacheFiles && totalBytes <= maxCacheBytes) break;
            if (file.filePath === protectedPath) continue;
            await safeUnlink(file.filePath);
            totalFiles -= 1;
            totalBytes -= file.size;
        }
    }

    async function downloadVideo(identity) {
        await fs.promises.mkdir(cacheDir, { recursive: true });
        const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const temporaryPrefix = `${identity.videoId}-${nonce}`;
        const outputTemplate = path.join(cacheDir, `${temporaryPrefix}.%(ext)s`);
        const canonicalUrl = `https://www.tiktok.com/@${encodeURIComponent(identity.username)}/video/${identity.videoId}`;
        const args = [
            '--no-config',
            '--quiet',
            '--no-warnings',
            '--no-playlist',
            '--socket-timeout', '20',
            '--retries', '2',
            '--fragment-retries', '2',
            '--max-filesize', `${Math.max(1, Math.floor(maxVideoBytes / (1024 * 1024)))}M`,
            '--format', 'best[ext=mp4]/best',
            '--output', outputTemplate,
            '--', canonicalUrl
        ];
        const childEnvironment = { ...process.env };
        if (proxyUrl) {
            childEnvironment.HTTP_PROXY = proxyUrl;
            childEnvironment.HTTPS_PROXY = proxyUrl;
            childEnvironment.ALL_PROXY = proxyUrl;
            childEnvironment.http_proxy = proxyUrl;
            childEnvironment.https_proxy = proxyUrl;
            childEnvironment.all_proxy = proxyUrl;
        }

        let stderr = '';
        try {
            await new Promise((resolve, reject) => {
                const child = spawn(ytDlpPath, args, {
                    cwd: cacheDir,
                    env: childEnvironment,
                    stdio: ['ignore', 'ignore', 'pipe']
                });
                const timeout = setTimeout(() => {
                    child.kill('SIGKILL');
                    reject(new VideoCacheError('VIDEO_DOWNLOAD_TIMEOUT'));
                }, downloadTimeoutMs);
                child.stderr.on('data', chunk => {
                    if (stderr.length < 16384) stderr += chunk.toString('utf8');
                });
                child.once('error', error => {
                    clearTimeout(timeout);
                    reject(new VideoCacheError(
                        error.code === 'ENOENT' ? 'VIDEO_DOWNLOADER_UNAVAILABLE' : 'VIDEO_DOWNLOAD_FAILED'
                    ));
                });
                child.once('close', code => {
                    clearTimeout(timeout);
                    if (code === 0) resolve();
                    else reject(new VideoCacheError(classifyDownloaderFailure(stderr)));
                });
            });

            const candidates = (await fs.promises.readdir(cacheDir))
                .filter(name => name.startsWith(`${temporaryPrefix}.`) && !name.endsWith('.part'));
            const downloadedName = candidates.find(name => name.toLowerCase().endsWith('.mp4'));
            if (!downloadedName) throw new VideoCacheError('VIDEO_FORMAT_UNSUPPORTED');

            const downloadedPath = path.join(cacheDir, downloadedName);
            const stat = await fs.promises.stat(downloadedPath);
            if (stat.size <= 0 || stat.size > maxVideoBytes) {
                throw new VideoCacheError('VIDEO_SIZE_INVALID');
            }
            const destination = finalPath(identity.videoId);
            await safeUnlink(destination);
            await fs.promises.rename(downloadedPath, destination);
            await cleanTemporaryFiles(temporaryPrefix);
            await pruneCache(destination);
            return destination;
        } catch (error) {
            await cleanTemporaryFiles(temporaryPrefix);
            if (error instanceof VideoCacheError) throw error;
            throw new VideoCacheError('VIDEO_DOWNLOAD_FAILED');
        }
    }

    async function ensureVideo(username, videoId) {
        const identity = normalizeVideoIdentity(username, videoId);
        const cached = await validCachedFile(identity.videoId);
        if (cached) return cached;

        let job = downloadJobs.get(identity.videoId);
        if (!job) {
            const performDownload = typeof options.downloadVideo === 'function'
                ? options.downloadVideo
                : downloadVideo;
            job = downloadScheduler
                .schedule(() => performDownload(identity))
                .finally(() => downloadJobs.delete(identity.videoId));
            downloadJobs.set(identity.videoId, job);
        }
        return job;
    }

    function getPrefetchStatus() {
        const scheduler = downloadScheduler.getStatus();
        return {
            active: Boolean(prefetchWorker),
            activeVideoId: activePrefetchVideoId,
            queued: prefetchQueue.length,
            tracked: prefetchIds.size,
            completed: prefetchCompleted,
            failed: prefetchFailed,
            blocked: scheduler.blocked,
            blockedReason: scheduler.blockedReason,
            lastError: lastPrefetchError,
            scheduler
        };
    }

    function clearQueuedPrefetches() {
        while (prefetchQueue.length) {
            const queued = prefetchQueue.shift();
            prefetchIds.delete(queued.videoId);
        }
    }

    function startPrefetchWorker() {
        if (prefetchWorker || prefetchQueue.length === 0) return;

        prefetchWorker = (async () => {
            while (prefetchQueue.length > 0) {
                const schedulerStatus = downloadScheduler.getStatus();
                if (schedulerStatus.blocked) {
                    lastPrefetchError = schedulerStatus.blockedReason;
                    clearQueuedPrefetches();
                    break;
                }

                const identity = prefetchQueue.shift();
                activePrefetchVideoId = identity.videoId;
                try {
                    await ensureVideo(identity.username, identity.videoId);
                    prefetchCompleted += 1;
                    lastPrefetchError = null;
                } catch (error) {
                    const code = error instanceof VideoCacheError
                        ? error.code
                        : 'VIDEO_DOWNLOAD_FAILED';
                    prefetchFailed += 1;
                    lastPrefetchError = code;
                    if (BLOCKING_DOWNLOAD_CODES.has(code)) {
                        clearQueuedPrefetches();
                        break;
                    }
                } finally {
                    prefetchIds.delete(identity.videoId);
                    activePrefetchVideoId = null;
                }
            }
        })().finally(() => {
            prefetchWorker = null;
            if (prefetchQueue.length > 0 && !downloadScheduler.getStatus().blocked) {
                startPrefetchWorker();
            }
        });
    }

    async function enqueuePrefetch(items) {
        if (!Array.isArray(items) || items.length === 0 || items.length > maxPrefetchItems) {
            throw new VideoCacheError('INVALID_PREFETCH_ITEMS');
        }
        const schedulerStatus = downloadScheduler.getStatus();
        if (schedulerStatus.blocked) {
            throw new VideoCacheError(schedulerStatus.blockedReason || 'VIDEO_SOURCE_BLOCKED');
        }

        const results = [];
        for (const item of items) {
            const identity = normalizeVideoIdentity(item?.username, item?.videoId);
            const cached = await validCachedFile(identity.videoId);
            if (cached) {
                results.push({ videoId: identity.videoId, status: 'cached' });
                continue;
            }
            if (prefetchIds.has(identity.videoId) || downloadJobs.has(identity.videoId)) {
                results.push({ videoId: identity.videoId, status: 'deduplicated' });
                continue;
            }
            if (prefetchIds.size >= maxPrefetchItems) {
                results.push({ videoId: identity.videoId, status: 'queue_full' });
                continue;
            }
            prefetchIds.add(identity.videoId);
            prefetchQueue.push(identity);
            results.push({ videoId: identity.videoId, status: 'queued' });
        }

        startPrefetchWorker();
        return {
            status: 'accepted',
            items: results,
            prefetch: getPrefetchStatus()
        };
    }

    function resetDownloadHalt() {
        downloadScheduler.resetHalt();
        lastPrefetchError = null;
        if (prefetchQueue.length > 0) startPrefetchWorker();
    }

    async function serve(req, res, filePath) {
        const stat = await fs.promises.stat(filePath);
        const range = parseByteRange(req.get('range'), stat.size);
        res.set({
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=86400',
            'Content-Type': 'video/mp4',
            'Content-Disposition': 'inline',
            'X-Content-Type-Options': 'nosniff'
        });
        if (range?.invalid) {
            res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
            return;
        }

        const start = range?.start ?? 0;
        const end = range?.end ?? (stat.size - 1);
        const statusCode = range ? 206 : 200;
        if (range) res.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
        res.status(statusCode).set('Content-Length', String(end - start + 1));
        if (req.method === 'HEAD') {
            res.end();
            return;
        }

        const stream = fs.createReadStream(filePath, { start, end });
        stream.on('error', error => {
            if (!res.headersSent) res.status(500).json({ status: 'error', message: 'VIDEO_STREAM_FAILED' });
            else res.destroy(error);
        });
        res.on('close', () => {
            if (!res.writableEnded) stream.destroy();
        });
        stream.pipe(res);
    }

    return {
        ensureVideo,
        enqueuePrefetch,
        getPrefetchStatus,
        resetDownloadHalt,
        serve,
        pruneCache
    };
}

module.exports = {
    VideoCacheError,
    classifyDownloaderFailure,
    createSerialDownloadScheduler,
    createVideoCache,
    normalizeVideoIdentity,
    parseByteRange
};
