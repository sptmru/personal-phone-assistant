FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS tooling
RUN npm install --global pnpm@10.34.10
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY packages/authorization/package.json packages/authorization/
COPY packages/persistence/package.json packages/persistence/
COPY packages/shared-kernel/package.json packages/shared-kernel/
COPY packages/task-management/package.json packages/task-management/
COPY packages/telephony/package.json packages/telephony/
COPY packages/reasoning/package.json packages/reasoning/

FROM tooling AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY apps apps
COPY packages packages
COPY docs/contracts docs/contracts
RUN pnpm run build

FROM tooling AS dependencies
RUN pnpm install --prod --frozen-lockfile

FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build --chmod=a+rX /app/packages/persistence/migrations ./packages/persistence/migrations
USER node
CMD ["node", "dist/apps/api/src/index.js"]
