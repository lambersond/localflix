# syntax=docker/dockerfile:1

# Alpine rather than Debian: ffmpeg is current there and pulls in far fewer
# packages. Note that scanners only report Alpine issues that already have a fix,
# so a clean scan means "up to date", not "no vulnerabilities".
ARG NODE_IMAGE=node:22-alpine

# ── deps: install node_modules ───────────────────────────────────────────────
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# No package gets to run code here. Nothing needs to: better-sqlite3 and sharp
# ship prebuilt musl binaries, and ffmpeg-static would only download an ffmpeg
# we don't use (the image has Alpine's).
RUN npm ci --ignore-scripts

# ── builder: produce the standalone server bundle ────────────────────────────
FROM ${NODE_IMAGE} AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# npm installs sharp for every libc; only the musl build runs on Alpine.
RUN npm run build \
  && rm -rf .next/standalone/node_modules/@img/*-linux-* \
       .next/standalone/node_modules/@img/sharp-wasm32

# ── runner: just node, ffmpeg and the server ─────────────────────────────────
FROM ${NODE_IMAGE} AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATABASE_PATH=/data/media.sqlite \
    MEDIA_DIR=/media \
    IMAGE_DIR=/data/images \
    AVATAR_DIR=/data/avatars \
    LOG_DIR=/data/logs \
    FFMPEG_PATH=/usr/bin/ffmpeg

# Latest security fixes and ffmpeg for the transcode job; out go the package
# managers, which only the build needs.
RUN apk upgrade --no-cache \
  && apk add --no-cache ffmpeg \
  && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
       /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
       /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Named one by one: Next's file tracing also puts the whole project folder in
# `standalone`, source and all, and none of that belongs in a public image.
# Owned by root, so the server can't change its own code.
COPY --from=builder /app/.next/standalone/server.js ./next-server.js
COPY --from=builder /app/.next/standalone/package.json ./
COPY --from=builder /app/.next/standalone/node_modules ./node_modules
COPY --from=builder /app/.next/standalone/.next ./.next
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/drizzle ./drizzle
COPY docker/server.js docker/start.mjs docker/leave-root.mjs ./

# Everything the app writes lives under /data (sqlite + WAL, cached artwork,
# uploaded avatars, job logs), so a single mount persists it all, and the rest
# of the container can be read-only. Next insists on writing in two places of its
# own: resized images, kept in /data too, and static files it can remake.
RUN rm -rf .next/cache && ln -s /data/cache .next/cache \
  && ln -s /tmp/route-cache .next/server/route-cache \
  && rm -rf /media/* && mkdir -p /data /media && chown 1000:1000 /data /media

# Only the two real mount points. Declaring a NESTED path here (e.g.
# /data/images) makes Docker mount an anonymous volume over that subdirectory of
# a /data bind mount, so the data silently lands in /var/lib/docker/volumes
# instead of the host folder — and the host folder shows an empty directory.
# To put artwork on another disk, bind-mount /data/images or set IMAGE_DIR;
# neither needs a VOLUME declaration.
VOLUME ["/data", "/media"]
EXPOSE 3000

# No USER here on purpose. Containers made for an older image have a data folder
# that belongs to root, and it takes root to hand that over. start.mjs does so and
# then becomes an ordinary user before the server starts (see leave-root.mjs). With
# `user:` set in compose.yaml, as recommended, it isn't root for even a moment.

# Report health to Container Manager; allow a generous start period for
# first-boot migrations + index seed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/" || exit 1

# Leaves root, checks the mounts, then runs the server. instrumentation.ts applies
# migrations and starts the 3 AM scan scheduler on boot. Don't rename server.js:
# existing containers have this command stored.
CMD ["node", "server.js"]
