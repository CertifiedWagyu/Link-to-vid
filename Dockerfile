FROM node:22-slim

# Install ffmpeg, python, and the latest yt-dlp with browser impersonation
# support (curl_cffi). Impersonation helps with TikTok/Instagram blocks.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg python3 python3-pip ca-certificates \
  && pip3 install --break-system-packages --no-cache-dir "yt-dlp[default,curl-cffi]" \
  && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build && npm prune --production

ENV NODE_ENV=production
ENV PORT=10000
# Retry blocked platform requests with browser TLS impersonation.
ENV YTDLP_IMPERSONATE_FALLBACK=chrome
EXPOSE 10000

# Keep yt-dlp fresh: platforms change often. The update is best-effort and
# time-limited so a slow registry can never prevent the server from starting.
CMD ["sh", "-c", "timeout 120 pip3 install --break-system-packages --no-cache-dir -U 'yt-dlp[default,curl-cffi]' >/dev/null 2>&1 || true; npm start"]
