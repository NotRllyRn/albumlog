FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

FROM dependencies AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ARG NEXT_PUBLIC_SITE_URL
RUN pnpm build
RUN pnpm exec esbuild src/db/migrate.ts --bundle --platform=node --external:pg-native --outfile=migrate.cjs
RUN pnpm exec esbuild scripts/import-legacy.ts --bundle --platform=node --external:pg-native --external:node:sqlite --outfile=import-legacy.cjs
RUN pnpm exec esbuild scripts/backfill-popularity.ts --bundle --platform=node --external:pg-native --outfile=backfill-popularity.cjs

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
RUN mkdir -p /data/media && chown node:node /data/media
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/drizzle ./drizzle
COPY --from=build --chown=node:node /app/migrate.cjs ./
COPY --from=build --chown=node:node /app/import-legacy.cjs ./
COPY --from=build --chown=node:node /app/backfill-popularity.cjs ./

USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]

CMD ["sh", "-c", "node migrate.cjs && exec node server.js"]
