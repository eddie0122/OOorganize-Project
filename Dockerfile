# Build stage: install dependencies, build the workspace and deploy the server.
FROM node:24-bookworm-slim AS build

ENV CI=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

RUN npm install -g pnpm@12.30.1

WORKDIR /src

# Fetch dependencies first so they are cached while the sources change.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm fetch

COPY . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm build
RUN pnpm --filter @ooorganize/server deploy --legacy --prod /out

# Final stage: the deployed server plus the built web app.
FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
    OO_HOST=0.0.0.0 \
    OO_PORT=7788 \
    OO_DATA_DIR=/data \
    OO_WEB_DIR=/app/web

WORKDIR /app

COPY --from=build /out ./
COPY --from=build /src/apps/web/dist ./web

# Create the data directory in the image so a fresh named volume inherits
# ownership by the unprivileged user.
RUN mkdir -p /data && chown node:node /data

USER node

VOLUME ["/data"]
EXPOSE 7788

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.OO_PORT || '7788') + '/api/health', { signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.status === 200 ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/main.js"]
