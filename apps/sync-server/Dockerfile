FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json ./packages/core/
COPY packages/design-tokens/package.json ./packages/design-tokens/
COPY packages/sync-protocol/package.json ./packages/sync-protocol/
COPY apps/mobile/package.json ./apps/mobile/
COPY apps/sync-server/package.json ./apps/sync-server/

RUN npm ci --workspace=@cure/core --workspace=@cure/design-tokens --workspace=@cure/sync-protocol --workspace=@cure/mobile --workspace=@cure/sync-server --include-workspace-root=false --no-audit --no-fund

COPY tsconfig.base.json ./
COPY packages/core ./packages/core
COPY packages/design-tokens ./packages/design-tokens
COPY packages/sync-protocol ./packages/sync-protocol
COPY apps/mobile ./apps/mobile
COPY apps/sync-server ./apps/sync-server

RUN npm run build --workspace=@cure/mobile && npm run build --workspace=@cure/sync-server

FROM node:24-alpine AS runner
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json ./packages/core/
COPY packages/sync-protocol/package.json ./packages/sync-protocol/
COPY apps/sync-server/package.json ./apps/sync-server/

RUN npm ci --omit=dev --workspace=@cure/sync-server --include-workspace-root=false --no-audit --no-fund \
  && rm -rf /root/.npm \
  && mkdir -p /data \
  && chown -R node:node /app /data

COPY --from=builder --chown=node:node /app/apps/sync-server/dist ./apps/sync-server/dist
COPY --from=builder --chown=node:node /app/apps/mobile/dist ./apps/mobile/dist

ENV NODE_ENV=production
ENV PORT=8787
ENV CURE_DATA_DIR=/data
ENV CURE_MOBILE_DIST_DIR=/app/apps/mobile/dist
VOLUME ["/data"]
EXPOSE 8787

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/sync-server/dist/index.mjs"]
