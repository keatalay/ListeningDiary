FROM node:22-bookworm-slim
# git: the Roon API libraries are installed straight from RoonLabs' GitHub repos
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
ENV NODE_ENV=production DB_PATH=/data/listeningdiary.db ROON_CONFIG_DIR=/data PORT=8080
VOLUME /data
EXPOSE 8080
CMD ["node", "src/index.js"]
