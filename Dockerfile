# Build stage
#
# node:26-alpine is the ACTIVE LTS line, not the newest tag — roughly half of all
# Node majors never become LTS, so "newest" and "supported" are different things.
# Only the major belongs in this note. A patch version written here would be
# falsified by the next digest bump, which would arrive red for a reason nobody
# needs to act on. CI checks the claim instead, on every run
# (.github/scripts/check-base-image-pin.sh): `node:lts-alpine` and
# `node:26-alpine` must resolve to the same digest, and the digest pinned below
# must be a Node 26 image. The day 26 leaves LTS, that fails.
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# Runtime
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb

# The pinned base ships openssl 3.5.9-r0, which has CVE-2026-124709 (HIGH).
# Named packages rather than `apk upgrade`, so the rest of the image stays
# what the digest says. The marker is read by
# .github/scripts/check-base-image-workarounds.sh, which fails CI once the
# base digest carries 3.5.9-r2 itself; marker and RUN line go in that change.
# base-image-workaround: CVE-2026-124709 libcrypto3>=3.5.9-r2 libssl3>=3.5.9-r2
RUN apk add --no-cache --upgrade libcrypto3 libssl3
WORKDIR /app
ENV NODE_ENV=production

# Drop the npm that ships inside the base image. The entrypoint is plain `node`,
# so nothing here needs a package manager — and npm vendors its own dependency
# tree, which is where every HIGH/CRITICAL Trivy finding on this image came from:
# undici 6.26.0 (CVE-2026-12151), tar 7.5.16 (CVE-2026-59873/59874),
# brace-expansion 5.0.6 (CVE-2026-13149/14257/69152) and ip-address 10.2.0
# (CVE-2026-69192) — none of them ours (we ship undici 8.10.0), none of them
# reachable at runtime. Upgrading npm instead only moves the problem to the next
# advisory. Note this does not shrink the image: the files still sit in the base
# layer. It removes them from the final filesystem, which is what Trivy scans and
# what a process in the container can reach.
# yarn and corepack ship in the same base image for the same reason and go the
# same way: neither is reachable from `node dist/index.js`, and both carry
# their own vendored dependency trees for a scanner to find. Verified after a
# build with `docker run --rm --entrypoint sh <image> -c 'ls /opt
# /usr/local/lib/node_modules; which yarn npm npx corepack'`.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/lib/node_modules/corepack /usr/local/bin/corepack \
    /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The server reports its version from package.json at runtime. The lockfile is
# not copied: nothing reads it once node_modules exists, and it is the file a
# scanner reads to decide what the image contains — which would then describe
# the build tree rather than the runtime one.
COPY package.json ./

# Ownership proof for the MCP Registry: must match server.json's name exactly.
LABEL io.modelcontextprotocol.server.name="io.github.ni-c/audiobookshelf-mcp"

# Drop root: the node image ships an unprivileged `node` user (uid 1000).
USER node

# stdio transport only — no port, no healthcheck, and no child processes, so no
# tini either. The server starts without credentials (tools stay listable, so
# registries and sandbox inspectors can introspect it); every call then fails
# with the setup instructions instead of reaching the API.
#
# Run it with:
#   docker run -i --rm \
#     -e AUDIOBOOKSHELF_URL=https://abs.example.com \
#     -e AUDIOBOOKSHELF_API_KEY=… \
#     ghcr.io/ni-c/audiobookshelf-mcp
ENTRYPOINT ["node", "dist/index.js"]
