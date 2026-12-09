# Build stage: better-sqlite3 has no prebuilt binary for every platform
# (e.g. linux/arm64 on Apple Silicon), so give npm what it needs to compile it.
FROM node:22-bookworm-slim AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Runtime stage: just Node, the compiled modules and the app.
FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
ENV NODE_ENV=production DB_PATH=/data/listeningdiary.db ROON_CONFIG_DIR=/data PORT=8080
VOLUME /data
EXPOSE 8080
CMD ["node", "src/index.js"]
