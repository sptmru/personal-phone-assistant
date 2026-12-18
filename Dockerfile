FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS app
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY --chown=node:node migrations ./migrations
USER node
CMD ["node", "dist/main.js", "api"]

FROM app AS worker
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global @openai/codex@0.179.0 \
    && groupadd --gid 10001 ppa-codex \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/ppa-codex --no-create-home ppa-codex \
    && install -d -m 0700 -o 10001 -g 10001 /var/lib/ppa-codex
ENV CODEX_HOME=/var/lib/ppa-codex CODEX_UID=10001 CODEX_GID=10001
CMD ["node", "dist/main.js", "worker"]
