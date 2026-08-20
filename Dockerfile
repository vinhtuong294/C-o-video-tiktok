# Pinned, and pinned to the same version as the `puppeteer` dependency so the
# image's bundled Chrome matches what npm installs. `:latest` made every rebuild
# a silent Node/Chromium upgrade.
FROM ghcr.io/puppeteer/puppeteer:25.2.1

USER root

ARG YT_DLP_VERSION=2026.07.04
RUN curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp" \
    -o /usr/local/bin/yt-dlp \
    && chmod 0755 /usr/local/bin/yt-dlp

# Writable state directory for a mounted volume: refreshed cookies, scrape
# history, and the video cache. Owned by pptruser so the app can write to it.
RUN mkdir -p /app/state && chown -R pptruser:pptruser /app

USER pptruser

WORKDIR /app

# Switch back to root temporarily to adjust permissions if needed
# But standard usage allows copying files as the default user `pptruser`
COPY package*.json ./

RUN npm ci --omit=dev

# Copy application files. Secrets are supplied at runtime through environment variables.
COPY . .

# Expose port for Cloud Run
EXPOSE 3000

# Tell the runtime when Chromium has actually died, so a supervisor can act on
# it. /healthz reports 503 whenever the browser is not connected.
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# exec node directly rather than through npm: npm does not forward SIGTERM to
# its child, so the container never shut down gracefully and Chromium could be
# orphaned when the platform escalated to SIGKILL.
CMD ["node", "api-server.js"]
