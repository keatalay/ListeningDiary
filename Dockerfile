# Build stage: better-sqlite3 has no prebuilt binary for every platform
# (e.g. linux/arm64 on Apple Silicon), so give npm what it needs to compile it.
FROM node:22-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# The published image carries the app's Discogs key, like the Mac app does. It comes in
# as optional build secrets (discogs_key, discogs_secret); without them, no Discogs.
RUN --mount=type=secret,id=discogs_key --mount=type=secret,id=discogs_secret \
    mkdir -p build && node -e "const fs = require('fs'); const r = f => { try { return fs.readFileSync('/run/secrets/' + f, 'utf8').trim(); } catch { return ''; } }; const key = r('discogs_key'), secret = r('discogs_secret'); if (key && secret) fs.writeFileSync('build/discogs.json', JSON.stringify({ key, secret }));"

# Runtime stage: just Node, the compiled modules and the app.
FROM node:22-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/keatalay/ListeningDiary" \
      org.opencontainers.image.description="Fermata: a diary of the albums you play in Roon" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY package.json ./
COPY src ./src
COPY public ./public
ENV NODE_ENV=production DB_PATH=/data/listeningdiary.db ROON_CONFIG_DIR=/data PORT=8080
VOLUME /data
EXPOSE 8080 8443
CMD ["node", "src/index.js"]
