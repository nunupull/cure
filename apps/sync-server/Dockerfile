FROM node:24-slim AS builder
WORKDIR /app

COPY package.json ./
COPY packages/core/package.json ./packages/core/
COPY packages/sync-protocol/package.json ./packages/sync-protocol/
COPY apps/sync-server/package.json ./apps/sync-server/

RUN npm install --workspace=@cure/core --workspace=@cure/sync-protocol --workspace=@cure/sync-server --no-audit --no-fund

COPY tsconfig.base.json ./
COPY packages/core ./packages/core
COPY packages/sync-protocol ./packages/sync-protocol
COPY apps/sync-server ./apps/sync-server

RUN npm run build --workspace=@cure/sync-server

FROM node:24-alpine AS runner
WORKDIR /app

COPY apps/sync-server/package.json ./package.json
RUN node --input-type=module -e "import fs from 'node:fs'; const p = JSON.parse(fs.readFileSync('package.json', 'utf8')); delete p.dependencies['@cure/sync-protocol']; delete p.devDependencies; fs.writeFileSync('package.json', JSON.stringify(p, null, 2));" \
  && npm install --omit=dev --no-audit --no-fund

COPY --from=builder /app/apps/sync-server/dist ./dist

ENV NODE_ENV=production
ENV PORT=8787
ENV CURE_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8787

CMD ["node", "dist/index.mjs"]
