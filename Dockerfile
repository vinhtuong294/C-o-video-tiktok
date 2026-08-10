FROM ghcr.io/puppeteer/puppeteer:latest

USER root

ARG YT_DLP_VERSION=2026.07.04
RUN curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp" \
    -o /usr/local/bin/yt-dlp \
    && chmod 0755 /usr/local/bin/yt-dlp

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

# Start the server
CMD ["npm", "start"]
