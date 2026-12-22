# About

BSB (Better-Service-Base) is an event-driven microservices framework for Node.js and TypeScript with built-in cross-language schema validation (AnyVali / BSBType), type-safe events, and a pluggable architecture for config, logging, metrics, and events.  
It is production-ready and secure-by-default for validated APIs and distributed services, and can run as a single node or a geo-scaled cluster.  
Simplicity, flexibility, and expandability are core design goals.  
Node.js is the primary implementation. Native [Go](go/README.md), [Python](python/README.md), [.NET](dotnet/README.md), and [Rust](rust/README.md) hosts run application plugins and generate clients from shared contracts. Registry, Vault, and syslog servers remain shared Node services. Each native guide documents packaging, runtime options, and remaining SDK limitations.

See [repository layout and build outputs](docs/repository-layout.md) for framework/plugin separation, generated clients, SDK references and deployable artifacts.

[![Intro 1](http://img.youtube.com/vi/-ulXL44D_ZI/0.jpg)](http://www.youtube.com/watch?v=-ulXL44D_ZI)  
`#Sales pitch`

## Source/Github  
[![GitHub](https://img.shields.io/badge/license-AGPL--3.0--or--later_/_Commercial-orange)](https://github.com/BetterCorp/better-service-base)
[![GitHub Repo stars](https://img.shields.io/github/stars/BetterCorp/better-service-base)](https://github.com/BetterCorp/better-service-base) 
[![GitHub issues](https://img.shields.io/github/issues-raw/BetterCorp/better-service-base)](https://github.com/BetterCorp/better-service-base/issues) 
[![GitHub pull requests](https://img.shields.io/github/issues-pr-raw/BetterCorp/better-service-base)](https://github.com/BetterCorp/better-service-base/pulls)  
[![GitHub commit activity (branch)](https://img.shields.io/github/commit-activity/m/bettercorp/better-service-base/develop)](https://github.com/BetterCorp/better-service-base) 
[![GitHub last commit (branch)](https://img.shields.io/github/last-commit/bettercorp/better-service-base/develop)](https://github.com/BetterCorp/better-service-base)  
[![GitHub Workflow Status](https://img.shields.io/github/workflow/status/BetterCorp/better-service-base/Build%20and%20Publish%20Containers%20(LIVE))](https://github.com/BetterCorp/better-service-base/actions/workflows/tags.yml) 
[![Build and Publish (EA)](https://github.com/BetterCorp/better-service-base/actions/workflows/develop.yml/badge.svg?branch=develop)](https://github.com/BetterCorp/better-service-base/actions/workflows/develop.yml)
[![Build and Publish (RC)](https://github.com/BetterCorp/better-service-base/actions/workflows/master.yml/badge.svg?branch=master)](https://github.com/BetterCorp/better-service-base/actions/workflows/master.yml)
[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2FBetterCorp%2Fbetter-service-base.svg?type=shield&issueType=license)](https://app.fossa.com/projects/git%2Bgithub.com%2FBetterCorp%2Fbetter-service-base?ref=badge_shield&issueType=license)
[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2FBetterCorp%2Fbetter-service-base.svg?type=shield&issueType=security)](https://app.fossa.com/projects/git%2Bgithub.com%2FBetterCorp%2Fbetter-service-base?ref=badge_shield&issueType=security)

## Container/Docker 
[![GitHub](https://img.shields.io/badge/license-AGPL--3.0--or--later_/_Commercial-orange)](https://github.com/BetterCorp/better-service-base)
[![Docker Image Size](https://img.shields.io/docker/image-size/betterweb/service-base/latest)](https://hub.docker.com/r/betterweb/service-base) 
[![Docker Pulls](https://img.shields.io/docker/pulls/betterweb/service-base)](https://hub.docker.com/r/betterweb/service-base) 
[![Docker Image Version (latest semver)](https://img.shields.io/docker/v/betterweb/service-base?sort=semver)](https://hub.docker.com/r/betterweb/service-base) 

## NodeJS
[![GitHub](https://img.shields.io/badge/license-AGPL--3.0--or--later_/_Commercial-orange)](https://github.com/BetterCorp/better-service-base)
[![codecov](https://codecov.io/gh/BetterCorp/better-service-base/branch/master/graph/badge.svg)](https://codecov.io/gh/BetterCorp/better-service-base) 
[![node-current (scoped)](https://img.shields.io/node/v/@bsb/base)](https://www.npmjs.com/package/@bsb/base)
[![npm](https://img.shields.io/npm/dt/@bsb/base)](https://www.npmjs.com/package/@bsb/base)
[![npm bundle size (scoped)](https://img.shields.io/bundlephobia/min/@bsb/base)](https://www.npmjs.com/package/@bsb/base)
[![npm (scoped)](https://img.shields.io/npm/v/@bsb/base)](https://www.npmjs.com/package/@bsb/base)

### - Plugins  
[![NodeJS Plugins](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FBetterCorp%2Fbetter-service-base%2Fdocumentation%2Fplugin-stats.json&query=%24.nodejs.total&label=NodeJS%20Plugins)](https://bsbcode.dev/Market/) 
[![Service Plugins](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FBetterCorp%2Fbetter-service-base%2Fdocumentation%2Fplugin-stats.json&query=%24.nodejs.services&label=Service%20Plugins&color=a200ff)](https://bsbcode.dev/Market/Service/) 
[![Config Plugins](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FBetterCorp%2Fbetter-service-base%2Fdocumentation%2Fplugin-stats.json&query=%24.nodejs.config&label=Config%20Plugins&color=03A9F4)](https://bsbcode.dev/Market/Config/) 
[![Events Plugins](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FBetterCorp%2Fbetter-service-base%2Fdocumentation%2Fplugin-stats.json&query=%24.nodejs.events&label=Events%20Plugins&color=FB8C00)](https://bsbcode.dev/Market/Events/) 
[![Logging Plugins](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FBetterCorp%2Fbetter-service-base%2Fdocumentation%2Fplugin-stats.json&query=%24.nodejs.logging&label=Logging%20Plugins&color=43A047)](https://bsbcode.dev/Market/Logging/) 


## Sponsors  
[![Static Badge](https://img.shields.io/badge/BetterCorp-Open%20Source%20Initiative-19b5fe?logo)](https://bettercorp.dev/?ref=better-service-base-s-os) 
[![Static Badge](https://img.shields.io/badge/BrowserStack-Sponsored%20Open%20Source-0070F0?logo=browserstack)](https://www.browserstack.com/?ref=better-service-base-s-os) 



## Documentation/Usage

See [Getting Started](https://bsbcode.dev/GettingStarted/) for more details

## Workspace Notes

- Root `package-lock.json` is single source of truth for workspace installs.
- Workspace packages must not keep their own `package-lock.json`.
- Run installs from repo root only:
  ```bash
  npm install
  npm run ws:check-lockfiles
  ```
- `docs/` is workspace package and follows `@bsb/base` version.
- When bumping BSB version:
  ```bash
  npm run ws:version -- 9.1.11
  npm install
  ```
- When only syncing docs version and plugin `@bsb/base` ranges to current base:
  ```bash
  npm run ws:sync-versions
  npm install
  ```

## License

BetterCorp offers the BSB runtimes, tools, plugins and generated client code under
`AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial`. See [LICENSE](LICENSE).

The AGPL permits commercial use. If you distribute a covered work, follow its
source and notice requirements. If you modify BSB and users interact with the
modified version remotely over a network, section 13 requires you to offer
those users its corresponding source at no charge. Contact
[BetterCorp](https://www.bettercorp.dev/) for a separate agreement if you
need to keep covered changes private.

### Documentation and examples

The [MIT licence](LICENSE-MIT) covers the original docs website, tutorial snippets,
example contracts, demo applications and hand-written examples in this repository.
This includes the Node.js demo and sample services, native example projects and
the Rust example under the built-in plugins. Keep the MIT notice when reusing them.

The MIT grant covers the example source. BSB libraries and generated client code
keep their own terms, including when a demo bundles them. Check the terms of
the combined work before distributing it. Schema inputs and third-party
materials retain their own licences.

### Branding

Copyright © 2016–2026 BetterCorp (PTY) Ltd. All rights reserved for BetterCorp
and BSB logos and brand artwork. The software and documentation licences grant
no trademark rights. Third-party marks belong to their respective owners.
