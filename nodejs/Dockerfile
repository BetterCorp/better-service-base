# Copyright (C) 2024-2026 BetterCorp (PTY) Ltd
#
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
#
# See LICENSE for details.

ARG NODE_BASE_IMAGE=betterweb/node:26
ARG BSB_DEPENDENCIES=dependencies

# Stage 1: Build TypeScript
FROM ${NODE_BASE_IMAGE} AS builder

ARG BSB_VERSION=0.0.0
ARG BSB_BUNDLED_PLUGINS=
ENV NPM_CONFIG_AUDIT=false
ENV NPM_CONFIG_FUND=false
ENV NPM_CONFIG_PROGRESS=false
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
ENV NPM_CONFIG_YES=true

WORKDIR /build

# Keep workspace manifests at their lockfile paths. Installing the root lockfile
# beside nodejs/package.json changes the dependency graph.
COPY package.json package-lock.json ./
COPY nodejs/ ./nodejs/
COPY plugins/nodejs/ ./plugins/nodejs/
COPY docs/package.json ./docs/package.json
COPY docs/public/assets/images/bsb-logo.png ./docs/public/assets/images/bsb-logo.png
COPY tests/nodejs/package.json ./tests/nodejs/package.json
RUN npm ci --workspace nodejs --include-workspace-root=false

WORKDIR /build/nodejs
RUN npm version $BSB_VERSION --allow-same-version --no-git-tag-version --workspaces=false
RUN npm run build-release
RUN mkdir -p /tmp/bsb-pack && npm pack --pack-destination /tmp/bsb-pack

# Stage 2: Install the production graph from the same workspace lockfile.
FROM ${NODE_BASE_IMAGE} AS dependencies

ARG BSB_VERSION=0.0.0
ARG BSB_BUNDLED_PLUGINS=
ENV NPM_CONFIG_AUDIT=false
ENV NPM_CONFIG_FUND=false
ENV NPM_CONFIG_PROGRESS=false
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
ENV NPM_CONFIG_YES=true

WORKDIR /build
COPY package.json package-lock.json ./
COPY nodejs/package.json ./nodejs/package.json
COPY --from=builder /build/plugins/nodejs/ ./plugins/nodejs/
COPY docs/package.json ./docs/package.json
COPY tests/nodejs/package.json ./tests/nodejs/package.json
COPY --from=builder /tmp/bsb-pack/*.tgz /tmp/bsb-base.tgz
RUN npm ci --omit=dev --workspace nodejs --include-workspace-root=false
# Replace the build workspace link with the package BSB actually runs.
RUN rm node_modules/@bsb/base && mkdir node_modules/@bsb/base \
    && tar -xzf /tmp/bsb-base.tgz -C node_modules/@bsb/base --strip-components=1
RUN mkdir -p /home/bsb && mv node_modules /home/bsb/node_modules
WORKDIR /home/bsb
RUN printf '{"type":"module","private":true,"scripts":{"start":"node node_modules/@bsb/base/lib/cli.js","debug":"BSB_DEBUG=true node node_modules/@bsb/base/lib/cli.js","plugins":"node node_modules/@bsb/base/lib/scripts/list-plugin-search-paths.js"}}\n' > package.json
RUN npm pkg set "dependencies.@bsb/base=${BSB_VERSION}"
# Explicit extra packages remain an opt-in extension of the locked base image.
RUN if [ -n "$BSB_BUNDLED_PLUGINS" ]; then npm install --omit=dev --save-exact $BSB_BUNDLED_PLUGINS; fi
RUN rm -f package-lock.json

# Release builds select this stage directly. BuildKit skips the source build.
FROM ${NODE_BASE_IMAGE} AS packed
ARG BSB_VERSION
ARG BSB_PROFILE
ENV NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false
WORKDIR /build
COPY package.json package-lock.json ./
COPY .github/scripts/node-release.mjs ./
COPY packages/ ./packages/
RUN node node-release.mjs image "$BSB_PROFILE" && mkdir -p /home/bsb && mv runtime/* /home/bsb/

FROM ${BSB_DEPENDENCIES} AS installed

# Stage 3: Final image
FROM ${NODE_BASE_IMAGE} AS node

RUN mkdir -p /mnt /mnt/plugins /mnt/temp /home/bsb/.bsb

VOLUME /mnt/plugins
VOLUME /mnt/temp
WORKDIR /home/bsb

ENV NODE_ENV=production
ENV BSB_LIVE=true
ENV BSB_CONTAINER=true
ENV BSB_PLUGIN_DIRS=/mnt/plugins
ENV BSB_SYNC_PERMISSIONS=false
ENV NPM_CONFIG_AUDIT=false
ENV NPM_CONFIG_FUND=false
ENV NPM_CONFIG_PROGRESS=false
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
ENV NPM_CONFIG_YES=true

COPY nodejs/entrypoint.sh /home/bsb/entrypoint.sh
COPY nodejs/sync-permissions.sh /home/bsb/sync-permissions.sh
COPY nodejs/entrypoint.js /home/bsb/entrypoint.js
COPY nodejs/plugin-watcher.js /home/bsb/plugin-watcher.js
COPY nodejs/LICENSE /home/bsb/LICENSE

COPY --from=installed /home/bsb/package.json /home/bsb/package.json
COPY --from=installed /home/bsb/node_modules /home/bsb/node_modules

RUN sh /home/bsb/sync-permissions.sh

ENTRYPOINT [ "/home/bsb/entrypoint.sh" ]
CMD -

FROM node AS node-vault
EXPOSE 8080

FROM node AS node-registry
COPY --chown=node:node nodejs/registry.yaml /home/bsb/sec-config.yaml
EXPOSE 3210
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=5 CMD node -e "fetch('http://127.0.0.1:' + (process.env.BSB_REGISTRY_HEALTH_PORT || '3210') + '/health', {signal: AbortSignal.timeout(4000)}).then(async r => process.exit(r.ok && (await r.json()).status === 'ok' ? 0 : 1)).catch(() => process.exit(1))"

# Retain the default target for local source builds.
FROM node AS standalone
