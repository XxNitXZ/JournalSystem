# syntax=docker/dockerfile:1

# Images service (Node.js + TypeScript + Fastify, NIT-868) - production image.
#
# Build from the repository root, with services/images/ as the build context:
#   docker build -f infrastructure/images/Dockerfile -t medicore-images:dev services/images
#
# The image holds no configuration and no secrets: JWT_SECRET, IMAGES_DB_PASSWORD, the PG* connection settings and
# CLINICAL_URL come from the environment at run time (k8s/images.yaml, services/images/README.md).

# ---- Stage 1: compile TypeScript to JavaScript ----
FROM node:24-alpine AS build
WORKDIR /app

# Dependencies first, so this layer is reused while only the sources change. `npm ci` installs exactly the
# versions in package-lock.json (like a Maven build with fixed versions) and fails if the lock file doesn't match.
# --ignore-scripts: no package may run its own install scripts during the build (none needs one; sharp, the JPEG
# decoder, ships libvips prebuilt for Alpine's musl as the optional package @img/sharp-linuxmusl-x64).
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund

# Sources (see services/images/.dockerignore: no node_modules, dist, tests or .env files).
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---- Stage 2: production dependencies only (no TypeScript, ESLint or type packages) ----
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 # sharp's glibc builds are installed as well (package-lock.json does not record libc); Alpine uses the musl ones.
 && rm -rf node_modules/@img/sharp-linux-* node_modules/@img/sharp-libvips-linux-*

# ---- Stage 3: runtime, as a non-root user ----
FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Only what runs: the compiled JavaScript, the SQL migrations and the production dependencies. Owned by root and
# read-only for the service user, so the running process cannot change its own code.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations

# A fixed numeric user (not root, not the image's `node` user 1000), so Kubernetes' runAsNonRoot can verify it.
USER 10001:10001
EXPOSE 3000

# `node` directly (not `npm start`): it receives SIGTERM from Kubernetes itself and shuts down gracefully.
CMD ["node", "dist/server.js"]
