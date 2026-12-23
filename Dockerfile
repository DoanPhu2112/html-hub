# --- Stage 1: build the Excalidraw editor bundle (needs node_modules) ---
# Same Bun line that wrote bun.lock (lockfile v2); the output is browser JS, so it does not
# need to match the runtime's Bun version.
FROM oven/bun:1.4-alpine AS editor
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY scripts/build-editor.js ./scripts/build-editor.js
COPY src/editor ./src/editor
COPY public/theme.css ./public/theme.css
# The Penpot design page is a second entry of the same bundle (design.html).
COPY src/design ./src/design
# Arrow geometry shared with the server's AI layout review (src/ai-review.js).
COPY src/ai-geometry.js ./src/ai-geometry.js
# The HTML Hub AI Penpot plugin code (public/penpot-plugin/plugin.js) is built by the same script.
COPY src/penpot-plugin ./src/penpot-plugin
RUN bun scripts/build-editor.js

# --- Stage 2: server dependencies (production only: mammoth for .docx previews) ---
# The editor's packages are devDependencies, so they stay out of the runtime image.
FROM oven/bun:1.4-alpine AS deps
WORKDIR /deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# --- Stage 3: runtime ---
# Bun 1.4 for Bun.markdown (Markdown previews, src/document-preview.js).
FROM oven/bun:1.4-alpine
WORKDIR /app

# Claude Code CLI for AI edit (src/server.js runs it headless; off unless CLAUDE_CODE_OAUTH_TOKEN and
# AI_ALLOWED_EMAILS are set). Pinned; bump deliberately after checking the flags in claudeArgs().
# Native installer per https://code.claude.com/docs/en/setup: on Alpine (musl) it needs bash and curl,
# and Claude Code itself needs bash. The binary is copied out of root's home so the server can run it
# with a throwaway HOME; the server also disables auto-updates for every run.
ARG CLAUDE_CODE_VERSION=2.1.334
RUN apk add --no-cache bash \
  && apk add --no-cache --virtual .claude-install curl \
  && curl -fsSL https://claude.ai/install.sh | bash -s "${CLAUDE_CODE_VERSION}" \
  && install -m 0755 "$(readlink -f /root/.local/bin/claude)" /usr/local/bin/claude \
  && rm -rf /root/.local/bin/claude /root/.local/share/claude /root/.local/state/claude /root/.cache/claude /root/.claude /root/.claude.json \
  && apk del .claude-install \
  && claude --version
ENV NODE_ENV=production
ENV PORT=4173
ENV DATA_DIR=/app/data
ENV UPLOAD_DIR=/app/uploads

COPY package.json ./
COPY --from=deps /deps/node_modules ./node_modules
COPY categories.json ./categories.json
COPY src ./src
COPY public ./public
COPY --from=editor /build/public/editor ./public/editor
COPY --from=editor /build/public/penpot-plugin ./public/penpot-plugin

RUN mkdir -p /app/data /app/uploads
EXPOSE 4173
CMD ["bun", "src/server.js"]
