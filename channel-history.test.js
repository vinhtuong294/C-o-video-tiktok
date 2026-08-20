const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  ChannelHistoryError,
  computeDelta,
  createChannelHistoryStore,
  normalizeUsername,
  normalizeVideoId,
} = require("./channel-history");

async function makeStore(options = {}) {
  const historyDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "orcas-channel-history-"),
  );
  return {
    historyDir,
    store: createChannelHistoryStore({ historyDir, ...options }),
  };
}

test("normalizes safe usernames and video ids, rejects path traversal", () => {
  assert.equal(normalizeUsername("@creator.name"), "creator.name");
  assert.equal(normalizeVideoId("7659572980258721038"), "7659572980258721038");
  assert.throws(
    () => normalizeUsername("../../etc/passwd"),
    (error) =>
      error instanceof ChannelHistoryError &&
      error.code === "INVALID_CHANNEL_USERNAME",
  );
  assert.throws(
    () => normalizeVideoId("not-a-video-id"),
    (error) =>
      error instanceof ChannelHistoryError && error.code === "INVALID_VIDEO_ID",
  );
});

test("computeDelta returns null without a prior snapshot or non-advancing time", () => {
  const current = {
    scannedAt: "2026-08-06T00:00:00.000Z",
    viewCount: 100,
    likeCount: 10,
    commentCount: 1,
    shareCount: 1,
  };
  assert.equal(computeDelta(null, current), null);
  assert.equal(
    computeDelta(
      { ...current, scannedAt: "2026-08-06T00:00:00.000Z" },
      current,
    ),
    null,
  );
});

test("computeDelta subtracts the previous snapshot from the current one", () => {
  const previous = {
    scannedAt: "2026-08-05T00:00:00.000Z",
    viewCount: 100,
    likeCount: 10,
    commentCount: 1,
    shareCount: 1,
  };
  const current = {
    scannedAt: "2026-08-06T00:00:00.000Z",
    viewCount: 150,
    likeCount: 12,
    commentCount: 3,
    shareCount: 1,
  };
  assert.deepEqual(computeDelta(previous, current), {
    sinceScannedAt: previous.scannedAt,
    elapsedMs: 24 * 60 * 60 * 1000,
    viewCountDelta: 50,
    likeCountDelta: 2,
    commentCountDelta: 2,
    shareCountDelta: 0,
  });
});

test("first snapshot for a video has no delta but is saved to disk", async (t) => {
  const { historyDir, store } = await makeStore();
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  const results = await store.recordSnapshot({
    username: "creator.name",
    scannedAt: "2026-08-05T00:00:00.000Z",
    videos: [
      {
        videoId: "7659572980258721038",
        viewCount: 1000,
        likeCount: 50,
        commentCount: 5,
        shareCount: 2,
      },
    ],
  });

  assert.equal(results["7659572980258721038"].delta, null);
  assert.equal(results["7659572980258721038"].previousScannedAt, null);

  const history = await store.getHistory("creator.name", "7659572980258721038");
  assert.deepEqual(history, [
    {
      scannedAt: "2026-08-05T00:00:00.000Z",
      viewCount: 1000,
      likeCount: 50,
      commentCount: 5,
      shareCount: 2,
    },
  ]);
});

test("a later snapshot reports the view/like growth since the previous scrape", async (t) => {
  const { historyDir, store } = await makeStore();
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  await store.recordSnapshot({
    username: "creator.name",
    scannedAt: "2026-08-05T00:00:00.000Z",
    videos: [
      {
        videoId: "7659572980258721038",
        viewCount: 1000,
        likeCount: 50,
        commentCount: 5,
        shareCount: 2,
      },
    ],
  });
  const second = await store.recordSnapshot({
    username: "creator.name",
    scannedAt: "2026-08-06T00:00:00.000Z",
    videos: [
      {
        videoId: "7659572980258721038",
        viewCount: 1800,
        likeCount: 70,
        commentCount: 9,
        shareCount: 2,
      },
    ],
  });

  assert.equal(
    second["7659572980258721038"].previousScannedAt,
    "2026-08-05T00:00:00.000Z",
  );
  assert.deepEqual(second["7659572980258721038"].delta, {
    sinceScannedAt: "2026-08-05T00:00:00.000Z",
    elapsedMs: 24 * 60 * 60 * 1000,
    viewCountDelta: 800,
    likeCountDelta: 20,
    commentCountDelta: 4,
    shareCountDelta: 0,
  });

  const history = await store.getHistory("creator.name", "7659572980258721038");
  assert.equal(history.length, 2);
  assert.equal(history[1].viewCount, 1800);
});

test("a snapshot without viewCount is ignored instead of stored as zero", async (t) => {
  const { historyDir, store } = await makeStore();
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  const results = await store.recordSnapshot({
    username: "creator.name",
    scannedAt: "2026-08-05T00:00:00.000Z",
    videos: [{ videoId: "7659572980258721038", likeCount: 50 }],
  });

  assert.deepEqual(results, {});
  assert.deepEqual(
    await store.getHistory("creator.name", "7659572980258721038"),
    [],
  );
});

test("history per video is capped at maxEntriesPerVideo, dropping the oldest first", async (t) => {
  const { historyDir, store } = await makeStore({ maxEntriesPerVideo: 3 });
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  for (let day = 1; day <= 5; day += 1) {
    await store.recordSnapshot({
      username: "creator.name",
      scannedAt: `2026-08-0${day}T00:00:00.000Z`,
      videos: [
        {
          videoId: "7659572980258721038",
          viewCount: day * 100,
          likeCount: 0,
          commentCount: 0,
          shareCount: 0,
        },
      ],
    });
  }

  const history = await store.getHistory("creator.name", "7659572980258721038");
  assert.equal(history.length, 3);
  assert.deepEqual(
    history.map((entry) => entry.viewCount),
    [300, 400, 500],
  );
});

test("concurrent snapshots for the same username are serialized, not lost to a write race", async (t) => {
  const { historyDir, store } = await makeStore();
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  await Promise.all([
    store.recordSnapshot({
      username: "creator.name",
      scannedAt: "2026-08-05T00:00:00.000Z",
      videos: [
        {
          videoId: "7659572980258721038",
          viewCount: 100,
          likeCount: 0,
          commentCount: 0,
          shareCount: 0,
        },
      ],
    }),
    store.recordSnapshot({
      username: "creator.name",
      scannedAt: "2026-08-05T00:00:01.000Z",
      videos: [
        {
          videoId: "7662401212033142029",
          viewCount: 200,
          likeCount: 0,
          commentCount: 0,
          shareCount: 0,
        },
      ],
    }),
  ]);

  const first = await store.getHistory("creator.name", "7659572980258721038");
  const secondVideo = await store.getHistory(
    "creator.name",
    "7662401212033142029",
  );
  assert.equal(first.length, 1);
  assert.equal(secondVideo.length, 1);
});

test("getHistory returns an empty array for a video that was never recorded", async (t) => {
  const { historyDir, store } = await makeStore();
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  const history = await store.getHistory("creator.name", "7659572980258721038");
  assert.deepEqual(history, []);
});

test("getLastScannedAt reports when the channel was last scraped", async (t) => {
  const { historyDir, store } = await makeStore();
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  assert.equal(await store.getLastScannedAt("creator.name"), null);

  await store.recordSnapshot({
    username: "creator.name",
    scannedAt: "2026-08-20T04:00:00.000Z",
    videos: [{ videoId: "7659572980258721038", viewCount: 10 }],
  });
  assert.equal(
    await store.getLastScannedAt("creator.name"),
    "2026-08-20T04:00:00.000Z",
  );

  await store.recordSnapshot({
    username: "creator.name",
    scannedAt: "2026-08-20T05:30:00.000Z",
    videos: [{ videoId: "7659572980258721038", viewCount: 20 }],
  });
  assert.equal(
    await store.getLastScannedAt("creator.name"),
    "2026-08-20T05:30:00.000Z",
  );
});

test("getLastScannedAt tolerates history files written before the field existed", async (t) => {
  const { historyDir, store } = await makeStore();
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  await fs.promises.mkdir(historyDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(historyDir, "creator.name.json"),
    JSON.stringify({ videos: { 7659572980258721038: { history: [] } } }),
    "utf8",
  );

  assert.equal(await store.getLastScannedAt("creator.name"), null);
});

test("getLastScannedAt rejects an unsafe channel name like the other readers", async (t) => {
  const { historyDir, store } = await makeStore();
  t.after(() => fs.promises.rm(historyDir, { recursive: true, force: true }));

  await assert.rejects(
    store.getLastScannedAt("../../etc/passwd"),
    (error) => error.code === "INVALID_CHANNEL_USERNAME",
  );
});
