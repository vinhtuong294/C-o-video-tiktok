-- Postgres backend for channel scrape history.
--
-- The file store keeps one JSON document per channel and rewrites it on every
-- scrape, which is fine for a single container on a mounted volume but cannot
-- be shared by two of them. This table is the same data in a form ORCAS can
-- query directly and more than one instance can write to.
--
-- Apply with:  psql "$TIKTOK_HISTORY_DATABASE_URL" -f db/channel-history.sql
-- The service also applies it itself at startup, so running this by hand is
-- only needed when the service's role may not create tables.

CREATE TABLE IF NOT EXISTS tiktok_channel_snapshots (
    channel_handle TEXT        NOT NULL,
    video_id       TEXT        NOT NULL,
    scanned_at     TIMESTAMPTZ NOT NULL,
    view_count     BIGINT,
    like_count     BIGINT,
    comment_count  BIGINT,
    share_count    BIGINT,
    -- Re-scraping a channel twice within the same millisecond is a duplicate,
    -- not a second data point. The primary key makes that an upsert.
    PRIMARY KEY (channel_handle, video_id, scanned_at)
);

-- Serves both "latest snapshot for this video" (for the delta) and the
-- descending history listing.
CREATE INDEX IF NOT EXISTS tiktok_channel_snapshots_video_recent_idx
    ON tiktok_channel_snapshots (channel_handle, video_id, scanned_at DESC);

-- Serves "when was this channel last scraped", used to suppress duplicate
-- scrapes from a second scheduler.
CREATE INDEX IF NOT EXISTS tiktok_channel_snapshots_channel_recent_idx
    ON tiktok_channel_snapshots (channel_handle, scanned_at DESC);
