"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createChannelHistoryPgStore } = require("./channel-history-pg");

// Runs against a real Postgres when one is offered, and is skipped otherwise so
// `npm test` needs no database. To run it:
//
//   docker run -d --name pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=history_test \
//     -p 55432:5432 postgres:17-alpine
//   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/history_test npm test
const DATABASE_URL = process.env.TEST_DATABASE_URL;
const describe = DATABASE_URL ? test : test.skip;

let pool;

test.before(async () => {
  if (!DATABASE_URL) return;

  // Refuse to touch anything that is not obviously a scratch database: this
  // hook drops the table, and a mistyped URL should not be able to do that to
  // real history.
  const databaseName = new URL(DATABASE_URL).pathname.slice(1);
  if (!/test/i.test(databaseName)) {
    throw new Error(
      `TEST_DATABASE_URL must point at a database whose name contains "test"; got "${databaseName}"`,
    );
  }

  pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
  // Start from nothing so a rerun cannot inherit rows from the last one, and
  // so the first case genuinely exercises schema creation.
  await pool.query("DROP TABLE IF EXISTS tiktok_channel_snapshots");
});

test.after(async () => {
  if (pool) await pool.end();
});

// Each case gets its own channel handle, so cases stay independent without
// truncating a shared table.
let channelCounter = 0;
function freshChannel() {
  channelCounter += 1;
  return `creator.case${channelCounter}`;
}

function store(options = {}) {
  return createChannelHistoryPgStore({ pool, ...options });
}

describe("the schema is created on first use and reapplying it is harmless", async () => {
  const channel = freshChannel();

  // Two independent stores both apply the DDL; the second must not fail.
  await store().recordSnapshot({
    username: channel,
    scannedAt: "2026-08-20T01:00:00.000Z",
    videos: [{ videoId: "7659572980258721038", viewCount: 5 }],
  });
  const history = await store().getHistory(channel, "7659572980258721038");

  assert.equal(history.length, 1);
  assert.equal(history[0].viewCount, 5);
});

describe("a first snapshot has no delta, a later one reports growth", async () => {
  const channel = freshChannel();
  const subject = store();
  const videoId = "7659572980258721038";

  const first = await subject.recordSnapshot({
    username: channel,
    scannedAt: "2026-08-20T01:00:00.000Z",
    videos: [{ videoId, viewCount: 100, likeCount: 10 }],
  });
  assert.equal(first[videoId].previousScannedAt, null);
  assert.equal(first[videoId].delta, null);
  assert.equal(first[videoId].firstScannedAt, "2026-08-20T01:00:00.000Z");

  const second = await subject.recordSnapshot({
    username: channel,
    scannedAt: "2026-08-20T02:00:00.000Z",
    videos: [{ videoId, viewCount: 175, likeCount: 22 }],
  });
  assert.equal(second[videoId].previousScannedAt, "2026-08-20T01:00:00.000Z");
  assert.equal(second[videoId].firstScannedAt, "2026-08-20T01:00:00.000Z");
  assert.equal(second[videoId].delta.viewCountDelta, 75);
  assert.equal(second[videoId].delta.likeCountDelta, 12);
});

describe("history comes back oldest-first in the file store's shape", async () => {
  const channel = freshChannel();
  const subject = store();
  const videoId = "7659572980258721038";

  for (const [scannedAt, viewCount] of [
    ["2026-08-20T03:00:00.000Z", 10],
    ["2026-08-20T01:00:00.000Z", 1],
    ["2026-08-20T02:00:00.000Z", 5],
  ]) {
    await subject.recordSnapshot({
      username: channel,
      scannedAt,
      videos: [{ videoId, viewCount }],
    });
  }

  const history = await subject.getHistory(channel, videoId);

  assert.deepEqual(
    history.map((entry) => entry.viewCount),
    [1, 5, 10],
  );
  assert.deepEqual(Object.keys(history[0]).sort(), [
    "commentCount",
    "likeCount",
    "scannedAt",
    "shareCount",
    "viewCount",
  ]);
  assert.equal(history[0].shareCount, null, "absent counters stay null");
});

describe("a snapshot without a view count is dropped, not stored as zero", async () => {
  const channel = freshChannel();
  const subject = store();

  const results = await subject.recordSnapshot({
    username: channel,
    scannedAt: "2026-08-20T01:00:00.000Z",
    videos: [
      { videoId: "7659572980258721038", viewCount: null },
      { videoId: "7662401212033142029", viewCount: 3 },
    ],
  });

  assert.deepEqual(Object.keys(results), ["7662401212033142029"]);
  assert.deepEqual(
    await subject.getHistory(channel, "7659572980258721038"),
    [],
  );
});

describe("history per video is capped, dropping the oldest first", async () => {
  const channel = freshChannel();
  const subject = store({ maxEntriesPerVideo: 3 });
  const videoId = "7659572980258721038";

  for (let hour = 1; hour <= 5; hour += 1) {
    await subject.recordSnapshot({
      username: channel,
      scannedAt: `2026-08-20T0${hour}:00:00.000Z`,
      videos: [{ videoId, viewCount: hour * 10 }],
    });
  }

  const history = await subject.getHistory(channel, videoId);

  assert.equal(history.length, 3);
  assert.deepEqual(
    history.map((entry) => entry.viewCount),
    [30, 40, 50],
  );
});

describe("the cap applies per video, not per channel", async () => {
  const channel = freshChannel();
  const subject = store({ maxEntriesPerVideo: 2 });

  for (let hour = 1; hour <= 3; hour += 1) {
    await subject.recordSnapshot({
      username: channel,
      scannedAt: `2026-08-20T0${hour}:00:00.000Z`,
      videos: [
        { videoId: "7659572980258721038", viewCount: hour },
        { videoId: "7662401212033142029", viewCount: hour * 2 },
      ],
    });
  }

  assert.equal(
    (await subject.getHistory(channel, "7659572980258721038")).length,
    2,
  );
  assert.equal(
    (await subject.getHistory(channel, "7662401212033142029")).length,
    2,
  );
});

describe("re-scraping at the same instant updates rather than erroring", async () => {
  const channel = freshChannel();
  const subject = store();
  const videoId = "7659572980258721038";
  const scannedAt = "2026-08-20T01:00:00.000Z";

  await subject.recordSnapshot({
    username: channel,
    scannedAt,
    videos: [{ videoId, viewCount: 10 }],
  });
  await subject.recordSnapshot({
    username: channel,
    scannedAt,
    videos: [{ videoId, viewCount: 12 }],
  });

  const history = await subject.getHistory(channel, videoId);
  assert.equal(history.length, 1);
  assert.equal(history[0].viewCount, 12);
});

describe("getLastScannedAt reports the newest scrape, or null when there is none", async () => {
  const channel = freshChannel();
  const subject = store();

  assert.equal(await subject.getLastScannedAt(channel), null);

  await subject.recordSnapshot({
    username: channel,
    scannedAt: "2026-08-20T01:00:00.000Z",
    videos: [{ videoId: "7659572980258721038", viewCount: 1 }],
  });
  await subject.recordSnapshot({
    username: channel,
    scannedAt: "2026-08-20T04:30:00.000Z",
    videos: [{ videoId: "7662401212033142029", viewCount: 2 }],
  });

  assert.equal(
    await subject.getLastScannedAt(channel),
    "2026-08-20T04:30:00.000Z",
  );
});

describe("one channel's history never leaks into another's", async () => {
  const mine = freshChannel();
  const theirs = freshChannel();
  const subject = store();
  const videoId = "7659572980258721038";

  await subject.recordSnapshot({
    username: mine,
    scannedAt: "2026-08-20T01:00:00.000Z",
    videos: [{ videoId, viewCount: 100 }],
  });

  assert.deepEqual(await subject.getHistory(theirs, videoId), []);
  assert.equal(await subject.getLastScannedAt(theirs), null);

  // The same video id under another channel starts its own series.
  const results = await subject.recordSnapshot({
    username: theirs,
    scannedAt: "2026-08-20T02:00:00.000Z",
    videos: [{ videoId, viewCount: 7 }],
  });
  assert.equal(results[videoId].delta, null, "no delta across channels");
});

describe("unsafe identifiers are rejected before touching the database", async () => {
  const subject = store();

  await assert.rejects(
    subject.getHistory("../../etc/passwd", "7659572980258721038"),
    (error) => error.code === "INVALID_CHANNEL_USERNAME",
  );
  await assert.rejects(
    subject.getHistory("creator.name", "not-a-video-id"),
    (error) => error.code === "INVALID_VIDEO_ID",
  );
  await assert.rejects(
    subject.getLastScannedAt("../../etc/passwd"),
    (error) => error.code === "INVALID_CHANNEL_USERNAME",
  );
});

describe("concurrent scrapes of one channel do not lose snapshots", async () => {
  const channel = freshChannel();
  const subject = store();
  const videoId = "7659572980258721038";

  await Promise.all(
    [1, 2, 3, 4].map((hour) =>
      subject.recordSnapshot({
        username: channel,
        scannedAt: `2026-08-20T0${hour}:00:00.000Z`,
        videos: [{ videoId, viewCount: hour * 10 }],
      }),
    ),
  );

  const history = await subject.getHistory(channel, videoId);
  assert.deepEqual(
    history.map((entry) => entry.viewCount),
    [10, 20, 30, 40],
  );
});

describe("a store is usable when the schema already exists", async () => {
  const channel = freshChannel();

  // Simulates a deployment whose role cannot run DDL: the migration was applied
  // out of band, and the store must not insist on applying it itself.
  const subject = createChannelHistoryPgStore({
    pool,
    readSchema: async () => "SELECT 1",
  });

  await subject.recordSnapshot({
    username: channel,
    scannedAt: "2026-08-20T01:00:00.000Z",
    videos: [{ videoId: "7659572980258721038", viewCount: 9 }],
  });

  assert.equal(
    (await subject.getHistory(channel, "7659572980258721038")).length,
    1,
  );
});
