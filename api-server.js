require("dotenv").config();
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
const { Pool } = require("pg");
const { createVideoCache, VideoCacheError } = require("./video-cache");
const {
  createChannelHistoryStore,
  ChannelHistoryError,
} = require("./channel-history");
const { createChannelScheduler } = require("./channel-scheduler");
const {
  PRODUCT_IMAGE_MAX_ASPECT,
  PRODUCT_IMAGE_MIN_ASPECT,
  PRODUCT_IMAGE_MIN_SIDE,
  classifyProductImage,
} = require("./image-classifier");
const { createProxyCircuit } = require("./proxy-circuit");
const {
  createBrowserSupervisor,
  createPageLimiter,
} = require("./browser-supervisor");
const { classifyTikTokPageState } = require("./tiktok-page-state");
const {
  collectChannelPayloadItems,
  findProductDetails,
  mergeChannelVideos,
  normalizeChannelHandle,
} = require("./tiktok-channel-parser");

puppeteer.use(StealthPlugin());

const app = express();
const PORT = Number(process.env.PORT || 3000);
const API_KEY = process.env.API_KEY;
const ALLOW_PRIVATE_NETWORK_WITHOUT_API_KEY =
  String(
    process.env.ALLOW_PRIVATE_NETWORK_WITHOUT_API_KEY || "",
  ).toLowerCase() === "true";

const proxyHost = process.env.TIKTOK_PROXY_HOST;
const proxyPort = process.env.TIKTOK_PROXY_PORT;
const proxyUsername = process.env.TIKTOK_PROXY_USERNAME;
const proxyPassword = process.env.TIKTOK_PROXY_PASSWORD;
const proxyConfigured = Boolean(
  proxyHost && proxyPort && proxyUsername && proxyPassword,
);
const proxyServer = proxyHost && proxyPort ? `${proxyHost}:${proxyPort}` : null;
const proxyAuthCircuit = createProxyCircuit({
  cooldownMs: process.env.TIKTOK_PROXY_AUTH_RETRY_COOLDOWN_MS,
});
const cookiesPath =
  process.env.TIKTOK_COOKIES_PATH || path.join(__dirname, "cookies.json");
const CAPTCHA_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const CHANNEL_LATEST_MAX_VIDEOS = 24;

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value, 10);
  const candidate = Number.isFinite(parsed) ? parsed : fallback;
  return Math.max(minimum, Math.min(candidate, maximum));
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function randomInteger(minimum, maximum) {
  return Math.floor(Math.random() * (maximum - minimum + 1)) + minimum;
}

const CHANNEL_BACKFILL_MAX_VIDEOS = boundedInteger(
  process.env.TIKTOK_CHANNEL_BACKFILL_MAX_VIDEOS,
  5000,
  100,
  5000,
);
const CHANNEL_BACKFILL_MAX_SCROLLS = boundedInteger(
  process.env.TIKTOK_CHANNEL_BACKFILL_MAX_SCROLLS,
  200,
  10,
  600,
);
const CHANNEL_BACKFILL_STAGNANT_ROUNDS = boundedInteger(
  process.env.TIKTOK_CHANNEL_BACKFILL_STAGNANT_ROUNDS,
  4,
  2,
  10,
);
const CHANNEL_BACKFILL_SCROLL_DELAY_MIN_MS = boundedInteger(
  process.env.TIKTOK_CHANNEL_BACKFILL_SCROLL_DELAY_MIN_MS,
  900,
  500,
  5000,
);
const CHANNEL_BACKFILL_SCROLL_DELAY_MAX_MS = Math.max(
  CHANNEL_BACKFILL_SCROLL_DELAY_MIN_MS,
  boundedInteger(
    process.env.TIKTOK_CHANNEL_BACKFILL_SCROLL_DELAY_MAX_MS,
    1300,
    500,
    8000,
  ),
);
const videoCache = createVideoCache({
  cacheDir:
    process.env.TIKTOK_VIDEO_CACHE_DIR ||
    path.join(path.dirname(cookiesPath), "video-cache"),
  maxCacheBytes: process.env.TIKTOK_VIDEO_CACHE_MAX_BYTES,
  maxCacheFiles: process.env.TIKTOK_VIDEO_CACHE_MAX_FILES,
  maxVideoBytes: process.env.TIKTOK_VIDEO_MAX_BYTES,
  downloadTimeoutMs: process.env.TIKTOK_VIDEO_DOWNLOAD_TIMEOUT_MS,
  minDownloadDelayMs: process.env.TIKTOK_VIDEO_MIN_DOWNLOAD_DELAY_MS,
  maxDownloadDelayMs: process.env.TIKTOK_VIDEO_MAX_DOWNLOAD_DELAY_MS,
  maxPrefetchItems: process.env.TIKTOK_VIDEO_PREFETCH_MAX_ITEMS,
  ytDlpPath: process.env.YT_DLP_PATH || "yt-dlp",
  shouldStop: () => {
    if (captchaDetected) return "CAPTCHA_DETECTED";
    if (!proxyConfigured) return "PROXY_NOT_CONFIGURED";
    if (proxyAuthCircuit.isBlocked()) return "PROXY_AUTH_FAILED";
    return "";
  },
  proxy: {
    host: proxyHost,
    port: proxyPort,
    username: proxyUsername,
    password: proxyPassword,
  },
});
const channelHistory = createChannelHistoryStore({
  historyDir:
    process.env.TIKTOK_CHANNEL_HISTORY_DIR ||
    path.join(path.dirname(cookiesPath), "channel-history"),
  maxEntriesPerVideo: process.env.TIKTOK_CHANNEL_HISTORY_MAX_ENTRIES,
});

const CHANNEL_SCHEDULER_ENABLED =
  String(process.env.TIKTOK_CHANNEL_SCHEDULER_ENABLED || "").toLowerCase() ===
  "true";
const orcasChannelsDatabaseUrl =
  process.env.TIKTOK_CHANNEL_SOURCE_DATABASE_URL || "";
const orcasChannelsPool = orcasChannelsDatabaseUrl
  ? new Pool({ connectionString: orcasChannelsDatabaseUrl, max: 2 })
  : null;

async function listActiveOrcasChannels() {
  if (!orcasChannelsPool) return [];
  const { rows } = await orcasChannelsPool.query(
    "SELECT channel_handle FROM trending_channels WHERE active = true ORDER BY channel_handle",
  );
  return rows
    .map((row) => String(row.channel_handle || "").trim())
    .filter((handle) => /^[A-Za-z0-9._]{2,64}$/.test(handle));
}

async function scrapeChannelViaSelf(username) {
  const url = new URL("/api/channel", `http://127.0.0.1:${PORT}`);
  url.searchParams.set("username", username);
  url.searchParams.set("mode", "latest");
  const response = await fetch(url, {
    headers: API_KEY ? { "X-API-Key": API_KEY } : {},
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.status !== "success") {
    throw new Error(body?.message || `HTTP_${response.status}`);
  }
  return body;
}

const channelScheduler = createChannelScheduler({
  enabled: CHANNEL_SCHEDULER_ENABLED && Boolean(orcasChannelsPool),
  listActiveChannels: listActiveOrcasChannels,
  scrapeChannel: scrapeChannelViaSelf,
  startupDelayMs: process.env.TIKTOK_CHANNEL_SCHEDULER_STARTUP_DELAY_MS,
  intervalMs: process.env.TIKTOK_CHANNEL_SCHEDULER_INTERVAL_MS,
  channelDelayMinMs: process.env.TIKTOK_CHANNEL_SCHEDULER_DELAY_MIN_MS,
  channelDelayMaxMs: process.env.TIKTOK_CHANNEL_SCHEDULER_DELAY_MAX_MS,
  maxChannelsPerRun: process.env.TIKTOK_CHANNEL_SCHEDULER_MAX_CHANNELS,
  shouldStop: () => {
    if (!browserSupervisor.isReady()) return "BROWSER_NOT_READY";
    if (captchaDetected) return "CAPTCHA_DETECTED";
    if (!proxyConfigured) return "PROXY_NOT_CONFIGURED";
    if (proxyAuthCircuit.isBlocked()) return "PROXY_AUTH_FAILED";
    return "";
  },
  log: (message) => console.log(`[channel-scheduler] ${message}`),
});

const CAPTCHA_MAX_HOLD_MS = boundedInteger(
  process.env.TIKTOK_CAPTCHA_MAX_HOLD_MS,
  0,
  0,
  24 * 60 * 60_000,
);
const BROWSER_HEARTBEAT_MS = boundedInteger(
  process.env.TIKTOK_BROWSER_HEARTBEAT_MS,
  30_000,
  5_000,
  10 * 60_000,
);

const pageLimiter = createPageLimiter({
  maxConcurrent: process.env.TIKTOK_MAX_CONCURRENT_PAGES,
  acquireTimeoutMs: process.env.TIKTOK_PAGE_ACQUIRE_TIMEOUT_MS,
});

const browserSupervisor = createBrowserSupervisor({
  launch: launchChromium,
  // Cookies live in the browser, so a relaunch has to reload them or every
  // page after a crash would browse logged out.
  onReady: async () => {
    cookies = loadCookies();
    console.log(`Loaded ${cookies.length} TikTok cookies.`);
  },
  minRetryDelayMs: process.env.TIKTOK_BROWSER_RETRY_MIN_MS,
  maxRetryDelayMs: process.env.TIKTOK_BROWSER_RETRY_MAX_MS,
  log: (message) => console.log(`[browser] ${message}`),
});

let cookies = [];
let captchaDetected = false;
let captchaDetectedAt = null;
let captchaSession = {
  status: "idle",
  page: null,
  entityType: null,
  entityId: null,
  username: null,
  detectedAt: null,
  solvedAt: null,
  cookiePersisted: false,
  error: null,
};

function markCaptchaDetected(context) {
  if (!captchaDetected) {
    captchaDetectedAt = new Date().toISOString();
    console.error(`CAPTCHA_DETECTED${context ? `: ${context}` : ""}`);
  }
  captchaDetected = true;
}

function markProxyAuthFailed(context) {
  const previous = proxyAuthCircuit.status();
  const current = proxyAuthCircuit.markFailed(context);
  if (!previous.failed || previous.state === "half_open") {
    console.error(`PROXY_AUTH_FAILED${context ? `: ${context}` : ""}`);
  }
  return current;
}

function markProxyHealthy() {
  const previous = proxyAuthCircuit.status();
  const current = proxyAuthCircuit.markHealthy();
  if (previous.failed) {
    console.log("PROXY_AUTH_RECOVERED");
  }
  return current;
}

function sendProxyAuthFailed(res, details = {}) {
  const proxyStatus = proxyAuthCircuit.status();
  return res.status(503).json({
    status: "error",
    message: "PROXY_AUTH_FAILED",
    proxyState: proxyStatus.state,
    retryAfterMs: proxyStatus.retryAfterMs,
    ...details,
  });
}

function sendProxyNotConfigured(res, details = {}) {
  return res.status(503).json({
    status: "error",
    message: "PROXY_NOT_CONFIGURED",
    ...details,
  });
}

function videoErrorStatusCode(code) {
  if (code.startsWith("INVALID_")) return 400;
  if (code === "PROXY_NOT_CONFIGURED") return 503;
  if (code === "PROXY_AUTH_FAILED") return 503;
  if (code === "CAPTCHA_DETECTED" || code === "VIDEO_SOURCE_BLOCKED")
    return 403;
  if (code === "VIDEO_SOURCE_RATE_LIMITED") return 429;
  if (code === "VIDEO_DOWNLOADER_UNAVAILABLE") return 503;
  return 502;
}

function sendCaptchaDetected(res, details = {}) {
  return res.status(403).json({
    status: "error",
    message: "CAPTCHA_DETECTED",
    ...details,
  });
}

async function inspectTikTokPageState(page) {
  const signals = await page
    .evaluate(() => {
      const pageUrl = String(window.location.href || "").toLowerCase();
      const bodyText = String(document.body?.innerText || "").toLowerCase();
      const challengeSelectors = [
        'iframe[src*="captcha" i]',
        'iframe[src*="verify" i]',
        '[id*="captcha" i]',
        '[class*="captcha" i]',
        '[data-e2e*="captcha" i]',
        ".secsdk-captcha-drag-icon",
        "#captcha_container",
      ].join(",");
      const isVisibleChallenge = (element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return (
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number.parseFloat(style.opacity || "1") > 0 &&
          rect.width >= 40 &&
          rect.height >= 24 &&
          rect.bottom > 0 &&
          rect.right > 0 &&
          rect.top < window.innerHeight &&
          rect.left < window.innerWidth
        );
      };
      const challengeElementVisible = Array.from(
        document.querySelectorAll(challengeSelectors),
      ).some(isVisibleChallenge);
      return {
        pageUrl,
        bodyText: bodyText.slice(0, 50_000),
        challengeElementVisible,
      };
    })
    .catch(() => ({
      pageUrl: "",
      bodyText: "",
      challengeElementVisible: false,
    }));
  return classifyTikTokPageState(signals);
}

async function pageHasCaptcha(page) {
  return (await inspectTikTokPageState(page)).kind === "captcha";
}

function captchaStatusPayload() {
  return {
    status: captchaSession.status,
    required: captchaSession.status === "required",
    solved: captchaSession.status === "solved",
    entityType: captchaSession.entityType,
    entityId: captchaSession.entityId,
    username: captchaSession.username,
    detectedAt: captchaSession.detectedAt,
    solvedAt: captchaSession.solvedAt,
    cookiePersisted: captchaSession.cookiePersisted,
    error: captchaSession.error,
    viewport: CAPTCHA_VIEWPORT,
    frameVersion: Date.now(),
  };
}

function mergeCookies(existingCookies, refreshedCookies) {
  const merged = new Map();
  for (const cookie of [...existingCookies, ...refreshedCookies]) {
    if (!cookie?.name || !cookie?.domain) continue;
    merged.set(`${cookie.name}|${cookie.domain}|${cookie.path || "/"}`, cookie);
  }
  return Array.from(merged.values());
}

async function persistCookiesFromPage(page) {
  const refreshed = await page.cookies(
    "https://www.tiktok.com/",
    "https://shop.tiktok.com/",
  );
  cookies = mergeCookies(cookies, refreshed);
  fs.mkdirSync(path.dirname(cookiesPath), { recursive: true });
  const temporaryPath = `${cookiesPath}.tmp`;
  fs.writeFileSync(
    temporaryPath,
    `${JSON.stringify(cookies, null, 2)}\n`,
    "utf8",
  );
  fs.renameSync(temporaryPath, cookiesPath);
  return cookies.length;
}

async function pageHasUsableMedia(page, entityType) {
  return page
    .evaluate(
      (type, productRules) => {
        const cleanUrl = (value) => {
          const url = String(value || "").trim();
          return url &&
            !/(?:captcha|verify|secsdk|puzzle|tiktok_shop_web_mono|tts_logo)/i.test(
              url,
            )
            ? url
            : "";
        };

        if (type === "product") {
          return Array.from(document.images).some((image) => {
            const src = cleanUrl(image.currentSrc || image.src);
            const width = Number(image.naturalWidth || image.width || 0);
            const height = Number(image.naturalHeight || image.height || 0);
            const aspectRatio = height > 0 ? width / height : 0;
            return (
              src &&
              /oec-general|tos-useast.*-i-|tos-maliva-i-o3syd03w52|tiktokcdn/i.test(
                src,
              ) &&
              width >= productRules.minSide &&
              height >= productRules.minSide &&
              aspectRatio >= productRules.minAspect &&
              aspectRatio <= productRules.maxAspect
            );
          });
        }

        try {
          const scriptData = document.getElementById(
            "__UNIVERSAL_DATA_FOR_REHYDRATION__",
          );
          const jsonData = scriptData
            ? JSON.parse(scriptData.textContent)
            : null;
          const item =
            jsonData?.["__DEFAULT_SCOPE__"]?.["webapp.video-detail"]?.itemInfo
              ?.itemStruct;
          if (
            cleanUrl(item?.video?.playAddr) &&
            cleanUrl(
              item?.video?.cover ||
                item?.video?.originCover ||
                item?.video?.dynamicCover,
            )
          )
            return true;
        } catch (_error) {
          // Fall through to rendered video/image elements.
        }

        const videoUrl = cleanUrl(document.querySelector("video")?.src);
        const coverUrl = Array.from(document.images)
          .map((image) => cleanUrl(image.currentSrc || image.src))
          .find(Boolean);
        return Boolean(videoUrl && coverUrl);
      },
      entityType,
      {
        minSide: PRODUCT_IMAGE_MIN_SIDE,
        minAspect: PRODUCT_IMAGE_MIN_ASPECT,
        maxAspect: PRODUCT_IMAGE_MAX_ASPECT,
      },
    )
    .catch(() => false);
}

async function measureImageOnPage(page, imageUrl) {
  return page
    .evaluate(
      (sourceUrl) =>
        new Promise((resolve) => {
          const finish = (width = 0, height = 0) =>
            resolve({
              width: Number(width || 0),
              height: Number(height || 0),
            });
          const matchingImage = Array.from(document.images).find(
            (image) =>
              image.currentSrc === sourceUrl || image.src === sourceUrl,
          );
          if (matchingImage?.naturalWidth && matchingImage?.naturalHeight) {
            finish(matchingImage.naturalWidth, matchingImage.naturalHeight);
            return;
          }

          const probe = new Image();
          const timeoutId = window.setTimeout(() => finish(), 6000);
          probe.onload = () => {
            window.clearTimeout(timeoutId);
            finish(probe.naturalWidth, probe.naturalHeight);
          };
          probe.onerror = () => {
            window.clearTimeout(timeoutId);
            finish();
          };
          probe.src = sourceUrl;
        }),
      imageUrl,
    )
    .catch(() => ({ width: 0, height: 0 }));
}

async function findRenderedProductImage(page) {
  return page
    .evaluate(
      (productRules) => {
        const candidates = Array.from(document.images)
          .map((image) => {
            const url = String(image.currentSrc || image.src || "").trim();
            const width = Number(image.naturalWidth || image.width || 0);
            const height = Number(image.naturalHeight || image.height || 0);
            return { url, width, height, area: width * height };
          })
          .filter((candidate) => {
            const aspectRatio =
              candidate.height > 0 ? candidate.width / candidate.height : 0;
            return (
              candidate.url &&
              !/(?:captcha|verify|secsdk|puzzle|tiktok_shop_web_mono|tts_logo|\.svg(?:\?|$))/i.test(
                candidate.url,
              ) &&
              /oec-general|tos-useast.*-i-|tos-maliva-i-o3syd03w52|tiktokcdn/i.test(
                candidate.url,
              ) &&
              candidate.width >= productRules.minSide &&
              candidate.height >= productRules.minSide &&
              aspectRatio >= productRules.minAspect &&
              aspectRatio <= productRules.maxAspect
            );
          })
          .sort((left, right) => right.area - left.area);
        return candidates[0] || null;
      },
      {
        minSide: PRODUCT_IMAGE_MIN_SIDE,
        minAspect: PRODUCT_IMAGE_MIN_ASPECT,
        maxAspect: PRODUCT_IMAGE_MAX_ASPECT,
      },
    )
    .catch(() => null);
}

function captchaHoldExpired() {
  if (CAPTCHA_MAX_HOLD_MS <= 0 || !captchaDetectedAt) return false;
  const heldForMs = Date.now() - Date.parse(captchaDetectedAt);
  return Number.isFinite(heldForMs) && heldForMs >= CAPTCHA_MAX_HOLD_MS;
}

async function refreshCaptchaSession() {
  if (captchaSession.status !== "required") return captchaStatusPayload();
  const page = captchaSession.page;
  if (!page || page.isClosed()) {
    // The retained challenge page is gone (Chromium crashed, or the tab was
    // closed). Nobody can solve a CAPTCHA that no longer exists. This used to
    // park the session in an `error` state that no endpoint could clear —
    // /api/captcha/complete answered 409 and never reached clearCaptchaSession
    // — so `captchaDetected` stayed true and every TikTok route failed closed
    // until someone redeployed. Release the hold instead; the next scrape
    // re-detects a live challenge and retains a fresh page.
    console.warn(
      `Released CAPTCHA hold for ${captchaSession.entityType} ${captchaSession.entityId}: CAPTCHA_PAGE_CLOSED.`,
    );
    await clearCaptchaSession();
    return captchaStatusPayload();
  }

  if (captchaHoldExpired()) {
    console.warn(
      `Released CAPTCHA hold for ${captchaSession.entityType} ${captchaSession.entityId}: ` +
        `unsolved for more than ${CAPTCHA_MAX_HOLD_MS}ms.`,
    );
    await clearCaptchaSession();
    return captchaStatusPayload();
  }

  const pageState = await inspectTikTokPageState(page);
  if (pageState.kind === "captcha") return captchaStatusPayload();
  if (pageState.kind === "unavailable") {
    console.warn(
      `Discarded false CAPTCHA session for ${captchaSession.entityType} ${captchaSession.entityId}: ` +
        pageState.reason,
    );
    await clearCaptchaSession();
    return captchaStatusPayload();
  }
  if (!(await pageHasUsableMedia(page, captchaSession.entityType)))
    return captchaStatusPayload();

  try {
    await persistCookiesFromPage(page);
    captchaSession.cookiePersisted = true;
    captchaSession.status = "solved";
    captchaSession.solvedAt = new Date().toISOString();
    captchaSession.error = null;
    captchaDetected = false;
    captchaDetectedAt = null;
    videoCache.resetDownloadHalt();
    console.log(
      `CAPTCHA session solved for ${captchaSession.entityType} ${captchaSession.entityId}.`,
    );
  } catch (error) {
    captchaSession.status = "error";
    captchaSession.error = `COOKIE_SAVE_FAILED: ${error.message}`;
  }
  return captchaStatusPayload();
}

async function retainCaptchaPage(page, details) {
  markCaptchaDetected(`${details.entityType} ${details.entityId}`);
  if (
    captchaSession.status === "required" &&
    captchaSession.page &&
    captchaSession.page !== page &&
    !captchaSession.page.isClosed()
  ) {
    await page.close().catch(() => {});
    console.log(
      `Preserved active CAPTCHA page for ${captchaSession.entityType} ${captchaSession.entityId}; ` +
        `closed duplicate challenge for ${details.entityType} ${details.entityId}.`,
    );
    return false;
  }
  captchaSession = {
    status: "required",
    page,
    entityType: details.entityType,
    entityId: String(details.entityId || ""),
    username: details.username || null,
    detectedAt: captchaDetectedAt,
    solvedAt: null,
    cookiePersisted: false,
    error: null,
  };
  return true;
}

async function clearCaptchaSession() {
  const page = captchaSession.page;
  if (page && !page.isClosed()) await page.close().catch(() => {});
  captchaSession = {
    status: "idle",
    page: null,
    entityType: null,
    entityId: null,
    username: null,
    detectedAt: null,
    solvedAt: null,
    cookiePersisted: false,
    error: null,
  };
  captchaDetected = false;
  captchaDetectedAt = null;
  videoCache.resetDownloadHalt();
}

function loadCookies() {
  try {
    if (process.env.TIKTOK_COOKIES_B64) {
      return JSON.parse(
        Buffer.from(process.env.TIKTOK_COOKIES_B64, "base64").toString("utf8"),
      );
    }

    if (process.env.TIKTOK_COOKIES_JSON) {
      return JSON.parse(process.env.TIKTOK_COOKIES_JSON);
    }

    if (fs.existsSync(cookiesPath)) {
      return JSON.parse(fs.readFileSync(cookiesPath, "utf8"));
    }
  } catch (error) {
    console.error("Invalid TikTok cookies configuration:", error.message);
  }

  return [];
}

async function launchChromium() {
  if (!proxyConfigured) {
    console.error(
      "PROXY_NOT_CONFIGURED: TikTok endpoints will fail closed until all " +
        "TIKTOK_PROXY_* environment variables are supplied.",
    );
  }
  console.log(
    `Starting browser${proxyServer ? ` with proxy ${proxyServer}` : ""}.`,
  );

  const launchTimeoutMs = Math.max(
    30_000,
    Math.min(
      Number(process.env.PUPPETEER_LAUNCH_TIMEOUT_MS) || 90_000,
      180_000,
    ),
  );
  const launchArgs = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-blink-features=AutomationControlled",
  ];

  if (proxyServer) {
    launchArgs.push(`--proxy-server=http://${proxyServer}`);
  }

  // Failures propagate on purpose: the supervisor owns retry and backoff, and
  // swallowing them here is what used to leave the service permanently down.
  return puppeteer.launch({
    headless: true,
    timeout: launchTimeoutMs,
    args: launchArgs,
  });
}

// Every scrape route starts here. A disconnected Chromium is relaunched on the
// spot, so a crash costs one slow request instead of a manual redeploy.
async function requireBrowser(res, details = {}) {
  try {
    return await browserSupervisor.ensureBrowser();
  } catch (error) {
    res.status(503).json({
      status: "error",
      message: error?.code || "BROWSER_NOT_READY",
      retryAfterMs: error?.retryAfterMs ?? null,
      ...details,
    });
    return null;
  }
}

function sendPageLimitBusy(res, details = {}) {
  const limits = pageLimiter.getStatus();
  return res.status(503).json({
    status: "error",
    message: "PAGE_LIMIT_TIMEOUT",
    maxConcurrentPages: limits.maxConcurrent,
    ...details,
  });
}

app.get("/healthz", (_req, res) => {
  const proxyStatus = proxyAuthCircuit.status();
  // Readiness means "Chromium answers right now", not "we once had a handle".
  // A stale object used to keep this endpoint green through a total outage, so
  // no supervisor ever restarted the container.
  const browserStatus = browserSupervisor.getStatus();
  res.status(browserStatus.ready ? 200 : 503).json({
    status: browserStatus.ready ? "ok" : browserStatus.state,
    browserReady: browserStatus.ready,
    browser: browserStatus,
    pages: pageLimiter.getStatus(),
    captchaDetected,
    captchaDetectedAt,
    proxyConfigured,
    proxyAuthFailed: proxyStatus.failed,
    proxyAuthFailedAt: proxyStatus.failedAt,
    proxyAuthState: proxyStatus.state,
    proxyAuthRetryAfterMs: proxyStatus.retryAfterMs,
    proxyAuthRetryCooldownMs: proxyStatus.cooldownMs,
    captcha: captchaStatusPayload(),
    videoPrefetch: videoCache.getPrefetchStatus(),
  });
});

app.use(express.json({ limit: "128kb" }));

app.use("/api", (req, res, next) => {
  if (!API_KEY) return next();

  const remoteAddress = req.socket.remoteAddress || "";
  const privateNetworkRequest =
    /^(::ffff:)?(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(
      remoteAddress,
    ) || remoteAddress === "::1";
  if (ALLOW_PRIVATE_NETWORK_WITHOUT_API_KEY && privateNetworkRequest)
    return next();

  const authorization = req.get("authorization") || "";
  const providedKey =
    req.get("x-api-key") || authorization.replace(/^Bearer\s+/i, "");
  const expected = Buffer.from(API_KEY);
  const provided = Buffer.from(providedKey);
  const matches =
    provided.length === expected.length &&
    crypto.timingSafeEqual(provided, expected);

  if (!matches) {
    return res.status(401).json({ status: "error", message: "Unauthorized" });
  }

  return next();
});

app.get("/api/captcha/status", async (_req, res) => {
  try {
    return res.json(await refreshCaptchaSession());
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
});

app.get("/api/captcha/frame", async (_req, res) => {
  try {
    const status = await refreshCaptchaSession();
    if (
      !status.required ||
      !captchaSession.page ||
      captchaSession.page.isClosed()
    ) {
      return res.status(409).json({
        status: "error",
        message: status.solved ? "CAPTCHA_SOLVED" : "CAPTCHA_NOT_ACTIVE",
        captcha: status,
      });
    }
    const frame = await captchaSession.page.screenshot({
      type: "jpeg",
      quality: 78,
      fullPage: false,
    });
    res.set({
      "Cache-Control": "no-store, max-age=0",
      "Content-Type": "image/jpeg",
      "X-Captcha-Width": String(CAPTCHA_VIEWPORT.width),
      "X-Captcha-Height": String(CAPTCHA_VIEWPORT.height),
    });
    return res.send(frame);
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
});

app.post("/api/captcha/drag", async (req, res) => {
  const rawPoints = Array.isArray(req.body?.points) ? req.body.points : [];
  if (rawPoints.length < 2 || rawPoints.length > 240) {
    return res
      .status(400)
      .json({ status: "error", message: "points must contain 2-240 items" });
  }
  const points = rawPoints.map((point) => ({
    x: Number(point?.x),
    y: Number(point?.y),
  }));
  if (
    points.some(
      (point) =>
        !Number.isFinite(point.x) ||
        !Number.isFinite(point.y) ||
        point.x < 0 ||
        point.x > 1 ||
        point.y < 0 ||
        point.y > 1,
    )
  ) {
    return res.status(400).json({
      status: "error",
      message: "point coordinates must be normalized",
    });
  }

  const page = captchaSession.page;
  if (captchaSession.status !== "required" || !page || page.isClosed()) {
    return res
      .status(409)
      .json({ status: "error", message: "CAPTCHA_NOT_ACTIVE" });
  }

  let mouseDown = false;
  try {
    await page.bringToFront();
    const first = points[0];
    await page.mouse.move(
      first.x * CAPTCHA_VIEWPORT.width,
      first.y * CAPTCHA_VIEWPORT.height,
    );
    await page.mouse.down();
    mouseDown = true;
    for (const point of points.slice(1)) {
      await page.mouse.move(
        point.x * CAPTCHA_VIEWPORT.width,
        point.y * CAPTCHA_VIEWPORT.height,
        { steps: 2 },
      );
      await new Promise((resolve) => setTimeout(resolve, 12));
    }
    await page.mouse.up();
    mouseDown = false;
    await new Promise((resolve) => setTimeout(resolve, 900));
    return res.json(await refreshCaptchaSession());
  } catch (error) {
    if (mouseDown) await page.mouse.up().catch(() => {});
    return res.status(500).json({ status: "error", message: error.message });
  }
});

app.post("/api/captcha/click", async (req, res) => {
  const x = Number(req.body?.x);
  const y = Number(req.body?.y);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    x > 1 ||
    y < 0 ||
    y > 1
  ) {
    return res
      .status(400)
      .json({ status: "error", message: "coordinates must be normalized" });
  }
  const page = captchaSession.page;
  if (captchaSession.status !== "required" || !page || page.isClosed()) {
    return res
      .status(409)
      .json({ status: "error", message: "CAPTCHA_NOT_ACTIVE" });
  }
  try {
    await page.mouse.click(
      x * CAPTCHA_VIEWPORT.width,
      y * CAPTCHA_VIEWPORT.height,
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    return res.json(await refreshCaptchaSession());
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
});

app.post("/api/captcha/reload", async (_req, res) => {
  const page = captchaSession.page;
  if (captchaSession.status !== "required" || !page || page.isClosed()) {
    return res
      .status(409)
      .json({ status: "error", message: "CAPTCHA_NOT_ACTIVE" });
  }
  try {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
    return res.json(await refreshCaptchaSession());
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
});

app.post("/api/captcha/complete", async (_req, res) => {
  try {
    const status = await refreshCaptchaSession();
    if (!status.solved || !status.cookiePersisted) {
      return res.status(409).json({
        status: "error",
        message: status.required
          ? "CAPTCHA_STILL_REQUIRED"
          : "CAPTCHA_NOT_SOLVED",
        captcha: status,
      });
    }
    const completed = { ...status };
    await clearCaptchaSession();
    return res.json({ status: "success", captcha: completed });
  } catch (error) {
    return res.status(500).json({ status: "error", message: error.message });
  }
});

// Operator escape hatch: give up on the held challenge and unblock scraping.
// /api/captcha/complete deliberately refuses to clear an unsolved session, so
// without this there is no way back other than restarting the process.
app.post("/api/captcha/abandon", async (_req, res) => {
  const abandoned = captchaStatusPayload();
  await clearCaptchaSession();
  console.warn(
    `CAPTCHA hold abandoned by operator (was ${abandoned.status} for ` +
      `${abandoned.entityType || "unknown"} ${abandoned.entityId || ""}).`,
  );
  return res.json({
    status: "success",
    abandoned,
    captcha: captchaStatusPayload(),
  });
});

app.get("/api/video-file", async (req, res) => {
  const { username, videoId } = req.query;
  if (!proxyConfigured)
    return sendProxyNotConfigured(res, { username, videoId });
  if (proxyAuthCircuit.isBlocked())
    return sendProxyAuthFailed(res, { username, videoId });
  try {
    const filePath = await videoCache.ensureVideo(username, videoId);
    return await videoCache.serve(req, res, filePath);
  } catch (error) {
    const code =
      error instanceof VideoCacheError ? error.code : "VIDEO_DOWNLOAD_FAILED";
    if (code === "PROXY_AUTH_FAILED") {
      markProxyAuthFailed(`video ${String(videoId || "").slice(0, 30)}`);
    }
    const statusCode = videoErrorStatusCode(code);
    console.error(
      `Video file preparation failed for ${String(videoId || "").slice(0, 30)}: ${code}`,
    );
    return res.status(statusCode).json({ status: "error", message: code });
  }
});

app.post("/api/video-prefetch", async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (captchaDetected) return sendCaptchaDetected(res);
  if (!proxyConfigured) return sendProxyNotConfigured(res);
  if (proxyAuthCircuit.isBlocked()) return sendProxyAuthFailed(res);

  try {
    const result = await videoCache.enqueuePrefetch(items);
    return res.status(202).json(result);
  } catch (error) {
    const code =
      error instanceof VideoCacheError ? error.code : "VIDEO_PREFETCH_FAILED";
    return res
      .status(videoErrorStatusCode(code))
      .json({ status: "error", message: code });
  }
});

app.get("/api/video-prefetch/status", (_req, res) => {
  res.json({ status: "success", prefetch: videoCache.getPrefetchStatus() });
});

app.get("/api/channel", async (req, res) => {
  let username;
  try {
    username = normalizeChannelHandle(req.query.username);
  } catch (_error) {
    return res.status(400).json({
      status: "error",
      message: "INVALID_CHANNEL_USERNAME",
    });
  }

  const crawlMode = String(req.query.mode || "latest")
    .trim()
    .toLowerCase();
  if (!["latest", "backfill"].includes(crawlMode)) {
    return res.status(400).json({
      status: "error",
      message: "INVALID_CHANNEL_CRAWL_MODE",
    });
  }
  const backfill = crawlMode === "backfill";
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(
        1,
        Math.min(
          requestedLimit,
          backfill ? CHANNEL_BACKFILL_MAX_VIDEOS : CHANNEL_LATEST_MAX_VIDEOS,
        ),
      )
    : backfill
      ? Math.min(500, CHANNEL_BACKFILL_MAX_VIDEOS)
      : 12;

  const browser = await requireBrowser(res);
  if (!browser) return;
  if (captchaDetected) {
    return sendCaptchaDetected(res, { username });
  }
  if (!proxyConfigured) {
    return sendProxyNotConfigured(res, { username });
  }
  const proxyAttempt = proxyAuthCircuit.acquire();
  if (!proxyAttempt.allowed) {
    return sendProxyAuthFailed(res, { username });
  }

  const profileUrl = `https://www.tiktok.com/@${encodeURIComponent(username)}`;
  const capturedItems = [];
  const capturedVideoIds = new Set();
  const responseTasks = [];
  let page;
  let pageSlot = null;
  let proxyVerified = false;

  try {
    pageSlot = await pageLimiter.acquire();
    page = await browser.newPage();
    await page.setViewport(CAPTCHA_VIEWPORT);
    if (proxyUsername && proxyPassword) {
      await page.authenticate({
        username: proxyUsername,
        password: proxyPassword,
      });
    }
    if (cookies.length > 0) await page.setCookie(...cookies);

    page.on("response", (response) => {
      let responseUrl = "";
      try {
        responseUrl = response.url();
      } catch (_error) {
        return;
      }
      if (!responseUrl.includes("/api/post/item_list/")) return;

      const task = response
        .json()
        .then((payload) => {
          const items = collectChannelPayloadItems(
            payload,
            Math.min(limit * 4, CHANNEL_BACKFILL_MAX_VIDEOS),
          );
          for (const item of items) {
            const source =
              item?.itemStruct && typeof item.itemStruct === "object"
                ? item.itemStruct
                : item;
            const videoId = String(
              source?.id ||
                source?.videoId ||
                source?.video_id ||
                source?.video?.id ||
                "",
            ).trim();
            if (
              !/^[0-9]{8,32}$/.test(videoId) ||
              capturedVideoIds.has(videoId)
            ) {
              continue;
            }
            capturedVideoIds.add(videoId);
            capturedItems.push(item);
          }
        })
        .catch(() => {});
      responseTasks.push(task);
    });

    const navigationResponse = await page.goto(profileUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    if (navigationResponse?.status() === 407) {
      markProxyAuthFailed(`channel ${username}`);
      return sendProxyAuthFailed(res, { username });
    }
    markProxyHealthy();
    proxyVerified = true;

    if (await pageHasCaptcha(page)) {
      await retainCaptchaPage(page, {
        entityType: "channel",
        entityId: username,
        username,
      });
      page = null;
      return sendCaptchaDetected(res, { username });
    }

    await page
      .waitForSelector('a[href*="/video/"]', { timeout: 8000 })
      .catch(() => {});
    let scrollRounds = 0;
    let stopReason = backfill ? "max_scrolls" : "latest_snapshot";
    if (backfill) {
      let stagnantRounds = 0;
      let lastProgress = -1;
      let lastScrollHeight = 0;
      let responseTaskCursor = 0;

      for (let round = 0; round < CHANNEL_BACKFILL_MAX_SCROLLS; round += 1) {
        scrollRounds = round + 1;
        await page.evaluate(() => {
          window.scrollTo({
            top: document.body.scrollHeight,
            behavior: "auto",
          });
        });
        await sleep(
          randomInteger(
            CHANNEL_BACKFILL_SCROLL_DELAY_MIN_MS,
            CHANNEL_BACKFILL_SCROLL_DELAY_MAX_MS,
          ),
        );
        const currentTasks = responseTasks.slice(responseTaskCursor);
        responseTaskCursor = responseTasks.length;
        if (currentTasks.length > 0) {
          await Promise.allSettled(currentTasks);
        }
        if (await pageHasCaptcha(page)) {
          await retainCaptchaPage(page, {
            entityType: "channel",
            entityId: username,
            username,
          });
          page = null;
          return sendCaptchaDetected(res, { username });
        }

        const pageProgress = await page.evaluate(() => ({
          anchorCount: document.querySelectorAll('a[href*="/video/"]').length,
          scrollHeight: document.body.scrollHeight,
        }));
        const progress =
          capturedItems.length + Number(pageProgress.anchorCount || 0);
        const scrollHeight = Number(pageProgress.scrollHeight || 0);

        if (capturedItems.length >= limit) {
          stopReason = "limit_reached";
          break;
        }
        if (progress <= lastProgress && scrollHeight <= lastScrollHeight) {
          stagnantRounds += 1;
        } else {
          stagnantRounds = 0;
        }
        lastProgress = progress;
        lastScrollHeight = scrollHeight;

        if (stagnantRounds >= CHANNEL_BACKFILL_STAGNANT_ROUNDS) {
          stopReason = "end_of_profile";
          break;
        }
      }
    } else {
      for (
        let round = 0;
        round < 2 && capturedItems.length < limit;
        round += 1
      ) {
        scrollRounds = round + 1;
        await page.evaluate(() => {
          window.scrollBy({
            top: Math.max(window.innerHeight * 0.9, 600),
            behavior: "auto",
          });
        });
        await sleep(650);
        if (await pageHasCaptcha(page)) {
          await retainCaptchaPage(page, {
            entityType: "channel",
            entityId: username,
            username,
          });
          page = null;
          return sendCaptchaDetected(res, { username });
        }
      }
    }

    const renderedItems = await page.evaluate((maxItems) => {
      const items = [];
      const seenIds = new Set();
      const pushItem = (item) => {
        const id = String(item?.id || item?.videoId || "").trim();
        if (!/^[0-9]{8,32}$/.test(id) || seenIds.has(id)) return;
        seenIds.add(id);
        items.push(item);
      };

      const anchors = Array.from(
        document.querySelectorAll('a[href*="/video/"]'),
      );
      for (const anchor of anchors) {
        const match = String(anchor.href || "").match(/\/video\/([0-9]{8,32})/);
        if (!match) continue;
        const tile =
          anchor.closest(
            '[data-e2e*="user-post-item"], [class*="DivItemContainer"]',
          ) || anchor.parentElement;
        const image = anchor.querySelector("img") || tile?.querySelector("img");
        const viewsNode = tile?.querySelector(
          '[data-e2e*="video-views"], strong, [class*="video-count"]',
        );
        const title = String(
          image?.alt ||
            anchor.getAttribute("aria-label") ||
            anchor.getAttribute("title") ||
            "",
        ).trim();
        pushItem({
          videoId: match[1],
          title,
          thumbnailUrl: image?.currentSrc || image?.src || null,
          canonicalUrl: anchor.href || null,
          viewCount: String(viewsNode?.textContent || "").trim(),
        });
        if (items.length >= maxItems * 2) break;
      }

      const scripts = [
        document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__"),
        document.getElementById("SIGI_STATE"),
      ].filter(Boolean);
      let visitedNodes = 0;

      const walk = (value, depth = 0) => {
        if (
          items.length >= maxItems * 4 ||
          visitedNodes >= 25000 ||
          depth > 12 ||
          value === null ||
          typeof value !== "object"
        )
          return;
        visitedNodes += 1;
        if (Array.isArray(value)) {
          value.forEach((child) => walk(child, depth + 1));
          return;
        }

        const id = String(value.id || value.videoId || "").trim();
        if (
          /^[0-9]{8,32}$/.test(id) &&
          value.video &&
          typeof value.video === "object"
        ) {
          pushItem({
            id,
            desc: value.desc,
            createTime: value.createTime,
            author: value.author,
            video: value.video,
            stats: value.stats,
            statsV2: value.statsV2,
            productId: value.productId,
            productName: value.productName,
            product: value.product,
            commerceInfo: value.commerceInfo,
            commerce: value.commerce,
            anchors: value.anchors,
            anchorInfo: value.anchorInfo,
            contents: value.contents,
            diversificationLabels: value.diversificationLabels,
          });
        }

        Object.values(value).forEach((child) => walk(child, depth + 1));
      };

      for (const script of scripts) {
        try {
          walk(JSON.parse(script.textContent || "{}"));
        } catch (_error) {
          // The rendered anchors above remain a safe fallback.
        }
      }
      return items;
    }, limit);

    await Promise.allSettled(responseTasks);
    const videos = mergeChannelVideos(
      [...capturedItems, ...renderedItems],
      username,
      limit,
    );
    const complete =
      backfill && videos.length > 0 && stopReason === "end_of_profile";
    const scannedAt = new Date().toISOString();

    let videosWithHistory = videos;
    if (videos.length > 0) {
      try {
        const history = await channelHistory.recordSnapshot({
          username,
          videos,
          scannedAt,
        });
        videosWithHistory = videos.map((video) => {
          const info = history[video.videoId] || null;
          return {
            ...video,
            previousScannedAt: info?.previousScannedAt ?? null,
            viewCountDelta: info?.delta?.viewCountDelta ?? null,
            likeCountDelta: info?.delta?.likeCountDelta ?? null,
            commentCountDelta: info?.delta?.commentCountDelta ?? null,
            shareCountDelta: info?.delta?.shareCountDelta ?? null,
          };
        });
      } catch (error) {
        console.error(
          `Channel history save failed for ${username}:`,
          error.message,
        );
      }
    }

    return res.json({
      status: "success",
      username,
      profileUrl,
      scannedAt,
      crawlMode,
      complete,
      stopReason,
      scrollRounds,
      requestedLimit: limit,
      ...(videos.length === 0 ? { warning: "CHANNEL_VIDEOS_NOT_FOUND" } : {}),
      videos: videosWithHistory,
    });
  } catch (error) {
    if (error?.code === "PAGE_LIMIT_TIMEOUT") return sendPageLimitBusy(res);
    console.error(`Channel scraping failed for ${username}:`, error.message);
    return res.status(500).json({
      status: "error",
      message: "CHANNEL_SCRAPE_FAILED",
      username,
    });
  } finally {
    if (proxyAttempt.probe && !proxyVerified) {
      proxyAuthCircuit.releaseProbe(proxyAttempt);
    }
    if (pageSlot) pageSlot.release();
    if (page) await page.close().catch(() => {});
  }
});

app.get("/api/channel/history", async (req, res) => {
  let username;
  try {
    username = normalizeChannelHandle(req.query.username);
  } catch (_error) {
    return res.status(400).json({
      status: "error",
      message: "INVALID_CHANNEL_USERNAME",
    });
  }

  const videoId = String(req.query.videoId || "").trim();
  if (!/^[0-9]{8,32}$/.test(videoId)) {
    return res.status(400).json({
      status: "error",
      message: "INVALID_VIDEO_ID",
    });
  }

  try {
    const history = await channelHistory.getHistory(username, videoId);
    return res.json({
      status: "success",
      username,
      videoId,
      history,
    });
  } catch (error) {
    const code =
      error instanceof ChannelHistoryError
        ? error.code
        : "CHANNEL_HISTORY_LOOKUP_FAILED";
    console.error(
      `Channel history lookup failed for ${username}/${videoId}:`,
      error.message,
    );
    return res.status(500).json({ status: "error", message: code });
  }
});

app.get("/api/channel-scheduler/status", (_req, res) => {
  res.json({ status: "success", scheduler: channelScheduler.getStatus() });
});

app.post("/api/channel-scheduler/run", async (_req, res) => {
  const result = await channelScheduler.runOnce("manual");
  res.json({
    status: "success",
    result,
    scheduler: channelScheduler.getStatus(),
  });
});

app.get("/api/video", async (req, res) => {
  const { username, videoId } = req.query;

  if (!username || !videoId) {
    return res
      .status(400)
      .json({ status: "error", message: "Missing username or videoId" });
  }

  const browser = await requireBrowser(res);
  if (!browser) return;
  if (captchaDetected) {
    return sendCaptchaDetected(res, { username, videoId });
  }
  if (!proxyConfigured) {
    return sendProxyNotConfigured(res, { username, videoId });
  }
  const proxyAttempt = proxyAuthCircuit.acquire();
  if (!proxyAttempt.allowed) {
    return sendProxyAuthFailed(res, { username, videoId });
  }

  const url = `https://www.tiktok.com/@${encodeURIComponent(username)}/video/${encodeURIComponent(videoId)}`;
  let page;
  let pageSlot = null;
  let proxyVerified = false;

  try {
    pageSlot = await pageLimiter.acquire();
    page = await browser.newPage();
    await page.setViewport(CAPTCHA_VIEWPORT);
    if (proxyUsername && proxyPassword) {
      await page.authenticate({
        username: proxyUsername,
        password: proxyPassword,
      });
    }
    if (cookies.length > 0) await page.setCookie(...cookies);

    const navigationResponse = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    if (navigationResponse?.status() === 407) {
      markProxyAuthFailed(`video ${videoId}`);
      return sendProxyAuthFailed(res, { username, videoId });
    }
    markProxyHealthy();
    proxyVerified = true;
    if (await pageHasCaptcha(page)) {
      await retainCaptchaPage(page, {
        entityType: "video",
        entityId: videoId,
        username,
      });
      page = null;
      return sendCaptchaDetected(res, { username, videoId });
    }

    const data = await page.evaluate(() => {
      let coverUrl = null;
      let videoUrl = null;
      let title = null;
      let productPayload = null;

      try {
        const scriptData = document.getElementById(
          "__UNIVERSAL_DATA_FOR_REHYDRATION__",
        );
        if (scriptData) {
          const jsonData = JSON.parse(scriptData.textContent);
          const itemInfo =
            jsonData["__DEFAULT_SCOPE__"]["webapp.video-detail"].itemInfo
              .itemStruct;
          videoUrl = itemInfo.video.playAddr;
          coverUrl =
            itemInfo.video.cover ||
            itemInfo.video.originCover ||
            itemInfo.video.dynamicCover;
          title = itemInfo.desc;
          productPayload = {
            productId: itemInfo.productId,
            product_id: itemInfo.product_id,
            productName: itemInfo.productName,
            product_name: itemInfo.product_name,
            product: itemInfo.product,
            products: itemInfo.products,
            commerceInfo: itemInfo.commerceInfo,
            commerce: itemInfo.commerce,
            anchors: itemInfo.anchors,
            anchorInfo: itemInfo.anchorInfo,
            contents: itemInfo.contents,
            isECVideo: itemInfo.isECVideo,
            isCommerce: itemInfo.isCommerce,
          };
        }
      } catch (_error) {
        // Fall back to the rendered page below.
      }

      if (!videoUrl) {
        const videoTag = document.querySelector("video");
        if (videoTag) {
          videoUrl =
            videoTag.currentSrc ||
            videoTag.src ||
            videoTag.querySelector("source")?.src ||
            null;
        }
      }
      if (!coverUrl) {
        const videoTag = document.querySelector("video");
        coverUrl = videoTag?.poster || null;
      }
      if (!coverUrl) {
        coverUrl =
          document.querySelector(
            'meta[property="og:image"], meta[name="twitter:image"]',
          )?.content || null;
      }
      if (!videoUrl) {
        videoUrl =
          document.querySelector(
            'meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]',
          )?.content || null;
      }
      if (!coverUrl) {
        const img = document.querySelector('img[style*="object-fit: cover"]');
        if (img) coverUrl = img.currentSrc || img.src;
      }

      return { coverUrl, videoUrl, title, productPayload };
    });

    if (!data.coverUrl && !data.videoUrl) {
      return res.status(502).json({
        status: "error",
        message: "VIDEO_MEDIA_NOT_FOUND",
        username,
        videoId,
      });
    }
    const product = findProductDetails(data.productPayload || {});
    const responseData = {
      coverUrl: data.coverUrl,
      videoUrl: data.videoUrl,
      title: data.title,
    };
    if (product.productId) {
      responseData.productId = product.productId;
      responseData.productUrl = product.productUrl;
    }
    if (product.productName) {
      responseData.productName = product.productName;
    }
    return res.json({ status: "success", username, videoId, ...responseData });
  } catch (error) {
    if (error?.code === "PAGE_LIMIT_TIMEOUT") return sendPageLimitBusy(res);
    console.error(`Video scraping failed for ${videoId}:`, error.message);
    return res.status(500).json({ status: "error", message: error.message });
  } finally {
    if (proxyAttempt.probe && !proxyVerified) {
      proxyAuthCircuit.releaseProbe(proxyAttempt);
    }
    if (pageSlot) pageSlot.release();
    if (page) await page.close();
  }
});

app.get("/api/shop", async (req, res) => {
  const { productId } = req.query;

  if (!productId) {
    return res
      .status(400)
      .json({ status: "error", message: "Missing productId" });
  }

  const browser = await requireBrowser(res);
  if (!browser) return;
  if (captchaDetected) {
    return sendCaptchaDetected(res, { productId });
  }
  if (!proxyConfigured) {
    return sendProxyNotConfigured(res, { productId });
  }
  const proxyAttempt = proxyAuthCircuit.acquire();
  if (!proxyAttempt.allowed) {
    return sendProxyAuthFailed(res, { productId });
  }

  const url = `https://shop.tiktok.com/us/pdp/${encodeURIComponent(productId)}`;
  let page;
  let pageSlot = null;
  let proxyVerified = false;

  try {
    pageSlot = await pageLimiter.acquire();
    page = await browser.newPage();
    await page.setViewport(CAPTCHA_VIEWPORT);
    if (proxyUsername && proxyPassword) {
      await page.authenticate({
        username: proxyUsername,
        password: proxyPassword,
      });
    }
    if (cookies.length > 0) await page.setCookie(...cookies);

    await page.setRequestInterception(true);
    page.on("request", (request) => {
      if (["font", "media"].includes(request.resourceType())) {
        request.abort();
      } else {
        request.continue();
      }
    });

    const navigationResponse = await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    if (navigationResponse?.status() === 407) {
      markProxyAuthFailed(`product ${productId}`);
      return sendProxyAuthFailed(res, { productId });
    }
    markProxyHealthy();
    proxyVerified = true;

    await page
      .waitForFunction(
        (productRules) => {
          const bodyText = String(document.body?.innerText || "").toLowerCase();
          const challengeVisible = Array.from(
            document.querySelectorAll(
              'iframe[src*="captcha" i], iframe[src*="verify" i], [id*="captcha" i], [class*="captcha" i]',
            ),
          ).some((element) => {
            const style = window.getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return (
              style.display !== "none" &&
              style.visibility !== "hidden" &&
              Number.parseFloat(style.opacity || "1") > 0 &&
              rect.width >= 40 &&
              rect.height >= 24
            );
          });
          if (
            challengeVisible ||
            bodyText.includes("captcha") ||
            bodyText.includes("verify to continue") ||
            bodyText.includes("security verification") ||
            bodyText.includes("drag the slider")
          )
            return true;

          return Array.from(document.images).some((img) => {
            const src = String(img.currentSrc || img.src || "").trim();
            const width = Number(img.naturalWidth || 0);
            const height = Number(img.naturalHeight || 0);
            const aspectRatio = height > 0 ? width / height : 0;
            return (
              src &&
              !/(?:captcha|verify|secsdk|puzzle|tiktok_shop_web_mono|tts_logo|\.svg(?:\?|$))/i.test(
                src,
              ) &&
              /oec-general|tos-useast.*-i-|tos-maliva-i-o3syd03w52|tiktokcdn/i.test(
                src,
              ) &&
              width >= productRules.minSide &&
              height >= productRules.minSide &&
              aspectRatio >= productRules.minAspect &&
              aspectRatio <= productRules.maxAspect
            );
          });
        },
        { timeout: 12000 },
        {
          minSide: PRODUCT_IMAGE_MIN_SIDE,
          minAspect: PRODUCT_IMAGE_MIN_ASPECT,
          maxAspect: PRODUCT_IMAGE_MAX_ASPECT,
        },
      )
      .catch(() => {});

    const initialPageState = await inspectTikTokPageState(page);
    if (initialPageState.kind === "unavailable") {
      console.log(`Product unavailable for Product ID: ${productId}`);
      return res.status(404).json({
        status: "error",
        message: "IMAGE_NOT_FOUND",
        reason: initialPageState.reason,
        productId,
      });
    }
    if (initialPageState.kind === "captcha") {
      await retainCaptchaPage(page, {
        entityType: "product",
        entityId: productId,
      });
      page = null;
      return sendCaptchaDetected(res, { productId });
    }

    let mainImageUrl = await page.evaluate(() => {
      // Kiểm tra xem có bị dính Captcha không
      const meta = document.querySelector('meta[property="og:image"]');
      if (
        meta &&
        !/(?:captcha|verify|secsdk|puzzle|tiktok_shop_web_mono|tts_logo)/i.test(
          meta.content,
        )
      )
        return meta.content;

      const imgs = Array.from(document.querySelectorAll("img"));
      // Lọc bỏ các ảnh liên quan đến captcha hoặc giao diện
      const validImgs = imgs.filter((img) => {
        const src = img.currentSrc || img.src;
        return (
          src &&
          !/(?:captcha|verify|secsdk|puzzle|tiktok_shop_web_mono|tts_logo|\.svg(?:\?|$))/i.test(
            src,
          )
        );
      });

      const productImgs = validImgs
        .map((img) => img.currentSrc || img.src)
        .filter((src) =>
          /oec-general|tos-useast.*-i-|tos-maliva-i-o3syd03w52|tiktokcdn/i.test(
            src,
          ),
        );
      if (productImgs.length > 0) return productImgs[0];

      let largestImg = null;
      let maxSize = 0;
      for (let img of validImgs) {
        let size = img.width * img.height;
        if (size > maxSize) {
          maxSize = size;
          largestImg = img.currentSrc || img.src;
        }
      }
      return largestImg;
    });

    let imageDimensions = mainImageUrl
      ? await measureImageOnPage(page, mainImageUrl)
      : { width: 0, height: 0 };
    let imageClassification = classifyProductImage({
      url: mainImageUrl,
      ...imageDimensions,
    });

    if (imageClassification.kind !== "product") {
      const renderedCandidate = await findRenderedProductImage(page);
      if (renderedCandidate) {
        mainImageUrl = renderedCandidate.url;
        imageDimensions = {
          width: renderedCandidate.width,
          height: renderedCandidate.height,
        };
        imageClassification = classifyProductImage({
          url: mainImageUrl,
          ...imageDimensions,
        });
      }
    }

    const finalPageState = await inspectTikTokPageState(page);
    if (finalPageState.kind === "unavailable") {
      console.log(`Product unavailable for Product ID: ${productId}`);
      return res.status(404).json({
        status: "error",
        message: "IMAGE_NOT_FOUND",
        reason: finalPageState.reason,
        productId,
      });
    }

    if (
      finalPageState.kind === "captcha" ||
      imageClassification.kind === "captcha" ||
      (mainImageUrl && /(?:captcha|verify|secsdk|puzzle)/i.test(mainImageUrl))
    ) {
      await retainCaptchaPage(page, {
        entityType: "product",
        entityId: productId,
      });
      page = null;
      console.log(
        `TikTok CAPTCHA image detected for Product ID ${productId}: ${imageClassification.reason}`,
      );
      return sendCaptchaDetected(res, { productId });
    }

    if (!mainImageUrl || imageClassification.kind !== "product") {
      console.log(`⚠️ Không tìm thấy ảnh hợp lệ cho Product ID: ${productId}`);
      return res
        .status(404)
        .json({ status: "error", message: "IMAGE_NOT_FOUND", productId });
    }

    console.log(`✅ Cào thành công Product ID: ${productId}`);
    res.json({
      status: "success",
      productId,
      mainImageUrl,
      width: imageDimensions.width,
      height: imageDimensions.height,
    });
  } catch (error) {
    if (error?.code === "PAGE_LIMIT_TIMEOUT") return sendPageLimitBusy(res);
    console.error(`Shop scraping failed for ${productId}:`, error.message);
    return res.status(500).json({ status: "error", message: error.message });
  } finally {
    if (proxyAttempt.probe && !proxyVerified) {
      proxyAuthCircuit.releaseProbe(proxyAttempt);
    }
    if (pageSlot) pageSlot.release();
    if (page) await page.close();
  }
});

app.get("/api/amazon/trends", async (req, res) => {
  const { keyword } = req.query;
  const browser = await requireBrowser(res);
  if (!browser) return;

  const url = keyword
    ? `https://www.amazon.com/s?k=${encodeURIComponent(keyword)}`
    : "https://www.amazon.com/gp/movers-and-shakers/";
  let page;
  let pageSlot = null;

  try {
    pageSlot = await pageLimiter.acquire();
    page = await browser.newPage();
    if (proxyUsername && proxyPassword) {
      await page.authenticate({
        username: proxyUsername,
        password: proxyPassword,
      });
    }

    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    );

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });

    const status = await page.evaluate(() => {
      if (document.querySelector('form[action="/errors/validateCaptcha"]'))
        return "CAPTCHA_ERROR";
      if (document.title.includes("Service Unavailable"))
        return "SERVICE_UNAVAILABLE";
      return "OK";
    });

    if (status === "CAPTCHA_ERROR") {
      console.log(`⚠️ Bị Amazon chặn Captcha`);
      return res
        .status(403)
        .json({ status: "error", message: "CAPTCHA_DETECTED", url });
    }
    if (status === "SERVICE_UNAVAILABLE") {
      return res
        .status(503)
        .json({ status: "error", message: "AMAZON_503_ERROR", url });
    }

    const data = await page.evaluate(() => {
      const items = Array.from(
        document.querySelectorAll(
          'div[data-component-type="s-search-result"], #gridItemRoot',
        ),
      );
      const results = [];

      items.slice(0, 20).forEach((item) => {
        const titleEl = item.querySelector(
          "h2 a span, ._cDEzb_p13n-sc-css-line-clamp-3_g3dy1, .p13n-sc-truncate-desktop-type2",
        );
        const linkEl = item.querySelector("h2 a, a.a-link-normal");
        const priceWholeEl = item.querySelector(
          ".a-price-whole, .p13n-sc-price",
        );
        const priceFractionEl = item.querySelector(".a-price-fraction");
        const reviewEl = item.querySelector(
          'span[aria-label*="out of 5 stars"], i[class*="a-icon-star"]',
        );
        const reviewCountEl = item.querySelector(
          'span[aria-label*="out of 5 stars"] + span[aria-label], .a-size-small',
        );

        if (titleEl) {
          const title = titleEl.innerText.trim();
          const link = linkEl
            ? "https://www.amazon.com" + linkEl.getAttribute("href")
            : url;

          let price = "Không có giá";
          if (priceWholeEl && priceFractionEl) {
            price = `$${priceWholeEl.innerText.replace(".", "")}.${priceFractionEl.innerText}`;
          } else if (priceWholeEl) {
            price = priceWholeEl.innerText.trim().startsWith("$")
              ? priceWholeEl.innerText.trim()
              : `$${priceWholeEl.innerText.replace(".", "")}`;
          }

          const rating = reviewEl
            ? reviewEl.getAttribute("aria-label") || reviewEl.innerText
            : "Chưa có đánh giá";
          const reviewCount = reviewCountEl
            ? reviewCountEl.getAttribute("aria-label") ||
              reviewCountEl.innerText
            : "0 đánh giá";

          results.push({ title, price, rating, reviewCount, link });
        }
      });

      return results;
    });

    console.log(`✅ Cào thành công Amazon Trend: ${url}`);
    res.json({ status: "success", count: data.length, data });
  } catch (error) {
    if (error?.code === "PAGE_LIMIT_TIMEOUT") return sendPageLimitBusy(res);
    console.error(`Amazon scraping failed:`, error.message);
    return res.status(500).json({ status: "error", message: error.message });
  } finally {
    if (pageSlot) pageSlot.release();
    if (page) await page.close();
  }
});

app.get("/api/etsy/trends", async (req, res) => {
  const { keyword } = req.query;
  const browser = await requireBrowser(res);
  if (!browser) return;

  const url = keyword
    ? `https://www.etsy.com/search?q=${encodeURIComponent(keyword)}&order=most_relevant`
    : "https://www.etsy.com/trends";
  let page;
  let pageSlot = null;

  try {
    pageSlot = await pageLimiter.acquire();
    page = await browser.newPage();
    if (proxyUsername && proxyPassword) {
      await page.authenticate({
        username: proxyUsername,
        password: proxyPassword,
      });
    }

    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    );

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });

    const isCaptcha = await page.$("#px-captcha");
    if (isCaptcha) {
      console.log(`⚠️ Bị Etsy chặn Captcha (PerimeterX)`);
      return res
        .status(403)
        .json({ status: "error", message: "CAPTCHA_DETECTED", url });
    }

    const data = await page.evaluate(() => {
      const items = Array.from(
        document.querySelectorAll(
          "div[data-search-results] li, .v2-listing-card",
        ),
      );
      const results = [];

      items.slice(0, 20).forEach((item) => {
        const linkEl = item.querySelector("a.listing-link, a");
        const titleEl = item.querySelector("h3, .v2-listing-card__title");
        const priceEl = item.querySelector(".currency-value");
        const reviewCountEl = item.querySelector(
          ".v2-listing-card__shop-rating span.wt-text-caption, .wt-text-caption",
        );

        if (linkEl && titleEl) {
          const title = titleEl.innerText.trim();
          const link = linkEl.getAttribute("href");
          const price = priceEl
            ? `$${priceEl.innerText.trim()}`
            : "Không có giá";
          const reviewCount = reviewCountEl
            ? reviewCountEl.innerText.trim()
            : "0 đánh giá";

          if (title.length > 5) {
            results.push({
              title,
              price,
              reviewCount,
              link: link.split("?")[0],
            });
          }
        }
      });

      return results;
    });

    console.log(`✅ Cào thành công Etsy Trend: ${url}`);
    res.json({ status: "success", count: data.length, data });
  } catch (error) {
    if (error?.code === "PAGE_LIMIT_TIMEOUT") return sendPageLimitBusy(res);
    console.error(`Etsy scraping failed:`, error.message);
    return res.status(500).json({ status: "error", message: error.message });
  } finally {
    if (pageSlot) pageSlot.release();
    if (page) await page.close();
  }
});

// Keeps recovery running when nothing is calling the API. Without it a service
// that crashed Chromium at 03:00 would stay down until the next request rather
// than healing on its own, and an abandoned CAPTCHA hold would never expire.
function startBrowserHeartbeat() {
  const timer = setInterval(() => {
    browserSupervisor.ensureBrowser().catch(() => {});
    if (captchaDetected) refreshCaptchaSession().catch(() => {});
  }, BROWSER_HEARTBEAT_MS);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

const server = app.listen(PORT, "0.0.0.0", async () => {
  console.log(`TikTok Scraper API listening on port ${PORT}.`);
  await browserSupervisor.ensureBrowser().catch((error) => {
    console.error(
      `Browser unavailable at startup (${error?.reason || error?.code}); ` +
        "retrying in the background.",
    );
  });
  startBrowserHeartbeat();
  if (channelScheduler.start()) {
    console.log("Channel scheduler started.");
  }
});

let shuttingDown = false;

// npm used to sit between the container runtime and node, so SIGTERM never
// reached this process and the platform fell back to SIGKILL: in-flight scrapes
// were cut and Chromium could outlive its parent. The Dockerfile now execs node
// directly, and these handlers make the signal mean something.
async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received; shutting down.`);

  channelScheduler.stop();
  await new Promise((resolve) => server.close(resolve));
  await browserSupervisor.close();
  await orcasChannelsPool?.end().catch(() => {});
  process.exit(exitCode);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Exit loudly rather than limping on in an unknown state. The container's
// restart policy is what brings the service back — see docker-compose.yml.
process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
  shutdown("uncaughtException", 1);
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
  shutdown("unhandledRejection", 1);
});
