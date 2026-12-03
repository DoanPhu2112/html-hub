# --- Stage 1: build the Excalidraw editor bundle (needs node_modules) ---
# Same Bun line that wrote bun.lock (lockfile v2); the output is browser JS, so it does not
# need to match the runtime's Bun version.
FROM oven/bun:1.4-alpine AS editor
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY scripts/build-editor.js ./scripts/build-editor.js
COPY src/editor ./src/editor
RUN bun scripts/build-editor.js

# --- Stage 2: runtime (server uses only Bun built-ins; no node_modules) ---
FROM oven/bun:1.2-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4173
ENV DATA_DIR=/app/data
ENV UPLOAD_DIR=/app/uploads

COPY package.json ./
COPY categories.json ./categories.json
COPY src ./src
COPY public ./public
COPY --from=editor /build/public/editor ./public/editor

RUN mkdir -p /app/data /app/uploads
EXPOSE 4173
CMD ["bun", "src/server.js"]
