FROM oven/bun:1.2-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4173
ENV DATA_DIR=/app/data
ENV UPLOAD_DIR=/app/uploads
ENV SESSION_TTL_DAYS=30
ENV AUTH_COOKIE_SECURE=false

COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile || bun install

COPY scripts ./scripts
COPY categories.json ./categories.json
COPY src ./src
COPY public ./public

RUN mkdir -p /app/data /app/uploads
EXPOSE 4173
CMD ["bun", "src/server.js"]
