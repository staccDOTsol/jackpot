# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY smart-players.mjs ./

# long-running smart-player loop
CMD ["node", "smart-players.mjs"]
