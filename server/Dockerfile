# syntax=docker/dockerfile:1
# Build context is the repository root (see compose.yaml), so the image can
# carry the web map built from web/ next to the server.

FROM node:22-bookworm-slim AS server-build
# Build tools only in case better-sqlite3 has no prebuilt binary for this CPU.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS web-build
WORKDIR /web
COPY web/ ./
# The web map is optional: without web/package.json the server shows a
# placeholder page.
RUN mkdir -p /out && if [ -f package.json ]; then \
      (npm ci || npm install) && npm run build && \
      if [ -d dist ]; then cp -r dist/. /out/; elif [ -d build ]; then cp -r build/. /out/; fi; \
    fi

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    WEB_DIR=/app/web
WORKDIR /app
COPY --from=server-build /src/package.json ./
COPY --from=server-build /src/node_modules ./node_modules
COPY --from=server-build /src/dist ./dist
COPY --from=web-build /out ./web
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
