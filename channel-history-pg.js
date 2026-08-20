"use strict";

const fs = require("fs");
const path = require("path");
const {
  computeDelta,
  normalizeUsername,
  normalizeVideoId,
  statSnapshot,
  VIDEO_ID_PATTERN,
} = require("./channel-history");

const SCHEMA_PATH = path.join(__dirname, "db", "channel-history.sql");

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toIsoOrNull(value) {
  if (!value) return null;
  const stamp = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : null;
}

// Postgres hands BIGINT back as a string so it cannot silently lose precision.
// View counts are far below 2^53, so a number is safe here and keeps the shape
// identical to the file store's.
function toCountOrNull(value) {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function rowToSnapshot(row) {
  return {
    scannedAt: toIsoOrNull(row.scanned_at),
    viewCount: toCountOrNull(row.view_count),
    likeCount: toCountOrNull(row.like_count),
    commentCount: toCountOrNull(row.comment_count),
    shareCount: toCountOrNull(row.share_count),
  };
}

/**
 * Postgres-backed twin of createChannelHistoryStore.
 *
 * Same three methods and the same return shapes, so api-server picks a backend
 * once at startup and no call site changes. It exists because the file store
 * keeps one JSON document per channel and rewrites it whole on every scrape:
 * correct for a single container on a mounted volume, but not shareable by two
 * of them, and not queryable by ORCAS.
 */
function createChannelHistoryPgStore(options = {}) {
  const pool = options.pool;
  if (!pool || typeof pool.query !== "function") {
    throw new TypeError("pool must be a pg Pool");
  }

  const maxEntriesPerVideo = positiveInteger(options.maxEntriesPerVideo, 500);
  const readSchema =
    typeof options.readSchema === "function"
      ? options.readSchema
      : () => fs.promises.readFile(SCHEMA_PATH, "utf8");

  let ready = null;

  // Applied lazily and once. The DDL is idempotent, so a deployment whose role
  // cannot create tables can apply db/channel-history.sql by hand instead and
  // this still succeeds.
  function ensureSchema() {
    if (!ready) {
      ready = readSchema().then((sql) => pool.query(sql));
      ready.catch(() => {
        ready = null;
      });
    }
    return ready;
  }

  async function recordSnapshot({ username, videos, scannedAt }) {
    const channel = normalizeUsername(username);
    const scannedAtIso = new Date(scannedAt || Date.now()).toISOString();
    await ensureSchema();

    const snapshots = new Map();
    for (const video of Array.isArray(videos) ? videos : []) {
      if (!video || !VIDEO_ID_PATTERN.test(String(video.videoId || ""))) {
        continue;
      }
      const current = statSnapshot(video, scannedAtIso);
      // A row with no view count is not a data point; the file store drops it
      // too, and storing it as zero would fake a collapse in the next delta.
      if (current.viewCount === null) continue;
      snapshots.set(String(video.videoId), current);
    }
    if (snapshots.size === 0) return {};

    const videoIds = [...snapshots.keys()];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // One round trip for the whole batch: the newest existing snapshot per
      // video, which is what every delta is measured against.
      const { rows: previousRows } = await client.query(
        `SELECT DISTINCT ON (video_id)
                video_id, scanned_at, view_count, like_count, comment_count, share_count
           FROM tiktok_channel_snapshots
          WHERE channel_handle = $1 AND video_id = ANY($2::text[])
          ORDER BY video_id, scanned_at DESC`,
        [channel, videoIds],
      );
      const previousByVideo = new Map(
        previousRows.map((row) => [row.video_id, rowToSnapshot(row)]),
      );

      const { rows: firstRows } = await client.query(
        `SELECT video_id, MIN(scanned_at) AS first_scanned_at
           FROM tiktok_channel_snapshots
          WHERE channel_handle = $1 AND video_id = ANY($2::text[])
          GROUP BY video_id`,
        [channel, videoIds],
      );
      const firstByVideo = new Map(
        firstRows.map((row) => [
          row.video_id,
          toIsoOrNull(row.first_scanned_at),
        ]),
      );

      const results = {};
      const values = [];
      const params = [channel];
      for (const [videoId, current] of snapshots) {
        const previous = previousByVideo.get(videoId) || null;
        results[videoId] = {
          firstScannedAt: firstByVideo.get(videoId) || scannedAtIso,
          previousScannedAt: previous ? previous.scannedAt : null,
          delta: computeDelta(previous, current),
        };
        const base = params.length;
        params.push(
          videoId,
          current.scannedAt,
          current.viewCount,
          current.likeCount,
          current.commentCount,
          current.shareCount,
        );
        values.push(
          `($1, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`,
        );
      }

      // Re-scraping within the same millisecond is a duplicate reading, not a
      // second data point, so the newer values win rather than erroring.
      await client.query(
        `INSERT INTO tiktok_channel_snapshots
           (channel_handle, video_id, scanned_at, view_count, like_count, comment_count, share_count)
         VALUES ${values.join(", ")}
         ON CONFLICT (channel_handle, video_id, scanned_at) DO UPDATE SET
           view_count = EXCLUDED.view_count,
           like_count = EXCLUDED.like_count,
           comment_count = EXCLUDED.comment_count,
           share_count = EXCLUDED.share_count`,
        params,
      );

      // Same cap as the file store, enforced per video, oldest dropped first.
      await client.query(
        `DELETE FROM tiktok_channel_snapshots victim
          USING (
            SELECT channel_handle, video_id, scanned_at,
                   ROW_NUMBER() OVER (
                     PARTITION BY video_id ORDER BY scanned_at DESC
                   ) AS position
              FROM tiktok_channel_snapshots
             WHERE channel_handle = $1 AND video_id = ANY($2::text[])
          ) ranked
          WHERE victim.channel_handle = ranked.channel_handle
            AND victim.video_id = ranked.video_id
            AND victim.scanned_at = ranked.scanned_at
            AND ranked.position > $3`,
        [channel, videoIds, maxEntriesPerVideo],
      );

      await client.query("COMMIT");
      return results;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function getHistory(username, videoId) {
    const channel = normalizeUsername(username);
    const video = normalizeVideoId(videoId);
    await ensureSchema();

    const { rows } = await pool.query(
      `SELECT scanned_at, view_count, like_count, comment_count, share_count
         FROM tiktok_channel_snapshots
        WHERE channel_handle = $1 AND video_id = $2
        ORDER BY scanned_at ASC`,
      [channel, video],
    );
    return rows.map(rowToSnapshot);
  }

  async function getLastScannedAt(username) {
    const channel = normalizeUsername(username);
    await ensureSchema();

    const { rows } = await pool.query(
      `SELECT MAX(scanned_at) AS last_scanned_at
         FROM tiktok_channel_snapshots
        WHERE channel_handle = $1`,
      [channel],
    );
    return toIsoOrNull(rows[0]?.last_scanned_at);
  }

  return { recordSnapshot, getHistory, getLastScannedAt };
}

module.exports = { createChannelHistoryPgStore, SCHEMA_PATH };
