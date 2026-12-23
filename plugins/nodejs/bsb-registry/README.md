# BSB Registry

Multi-language plugin registry for the BSB framework. Publish, discover, and install plugins across Node.js, C#, Go, Java, and Python.

## Architecture

The registry is two BSB plugins in one package (`@bsb/registry`):

| Plugin | Role |
|--------|------|
| **service-bsb-registry** | Core storage and business logic (event-driven, no HTTP) |
| **service-bsb-registry-ui** | Web UI + REST API on a single HTTP port (content negotiation) |

The UI plugin communicates with the core via BSB events -- they can run in the same process (`events-default`) or across services (`events-rabbitmq`).

## Quick Start

```bash
npm install
npm run build
npm run dev          # starts with sec-config.yaml
```

Web UI: `http://localhost:3210` with `sec-config.yaml`; the UI schema default used by `sec-config.minimal.yaml` is `3200`.

## Registry service image

The BSB release workflow builds `node-registry-VERSION` for Linux amd64 and arm64.
It installs the exact release archives for `@bsb/base`, `@bsb/config-vault`,
`@bsb/observable-axiom` and `@bsb/registry`. The registry package provides both
the storage service and the HTTP API and UI. The image contains no BetterPortal
application. Use `code.bettercorp.dev/bettercorp/service-base` or
`betterweb/service-base` with the verified multi-platform manifest digest.

Mount persistent storage at `/mnt/temp`. The supplied configuration serves
port 3210 and requires authentication for writes. Keep the port private until
access controls are configured. Mount a site-specific configuration read-only
at `/home/bsb/sec-config.yaml` to replace the defaults. Match the existing
database and upload paths, authentication settings and plugin identities.
Set `BSB_REGISTRY_HEALTH_PORT` when changing the configured HTTP port.
The image checks `/health`. Verify catalog reads separately.

### Upgrading file storage

1. Record the current image digest, routing, configuration and storage paths.
   Stop writes before the final snapshot. Keep a restorable copy of the
   complete volume and config, including any other services sharing it.
2. Stage the new digest privately on a separate restored volume. Run one
   writer per file database. The first list operation builds
   `registry-index-v1.json` if missing. Compare package versions, permissions,
   ownership and file counts with the snapshot before and after restart.
3. Check both authenticated and anonymous reads and a synthetic publication
   with the full licence expression. Keep unrelated routes on their existing
   services. Switch only the registry route after verification.
4. Verify the public endpoint before retrying failed registration jobs.
   For rollback, stop new writes, preserve any changes made since the
   snapshot, and restore the old digest, matching data and configuration
   together before restoring traffic.

## Docker Packaging For BSB

This project includes `Dockerfile` to build and package the registry as a BSB plugin repository artifact.

- Build image from repo root:
  ```bash
  docker build -f plugins/nodejs/bsb-registry/Dockerfile -t betterweb/bsb-registry-plugin:1.0.1 .
  ```
- Packaged output inside image:
  - `/mnt/plugins/@bsb/registry/<version>/`
  - `/mnt/plugins/@bsb/registry/latest/`

Use this output with BSB runtime images (`betterweb/service-base:node` or `betterweb/service-base:node-9.6.3`) by mounting/copying into `BSB_PLUGIN_DIRS` (default `/mnt/plugins`). Supports comma-separated paths for multiple plugin directories.

## Configuration

All configuration lives in `sec-config.yaml`:

```yaml
service-bsb-registry:
  database:
    type: file                   # 'file' or 'postgres'
    path: ./.temp/data           # runtime data directory
    publicationLimits:           # bounded file-backend growth
      maxVersionsPerPackage: 200
      maxPublicationsPerMinute: 120
  auth:
    requireAuth: true            # require token for publish/delete

service-bsb-registry-ui:
  port: 3200                     # single port for UI + API
  host: 0.0.0.0
  pageSize: 20                   # plugins per page
  uploadDir: ./.temp/registry-images
  # badgesFile is optional; defaults to ./BADGES.json in the built UI plugin dir.
  maxImageUploadMb: 5
```

See `sec-config.minimal.yaml`, `sec-config.yaml`, and `sec-config.production.yaml` for example configurations.
`sec-config.minimal.yaml` intentionally omits all UI configuration to exercise the built-in defaults.

### Runtime data and bundled defaults

Mutable runtime data and read-only plugin files deliberately use different roots:

| Setting or file | Relative path base |
|---|---|
| `service-bsb-registry.database.path` | Service process working directory |
| `service-bsb-registry-ui.uploadDir` | Service process working directory |
| `service-bsb-registry-ui.badgesFile` | UI `pluginCwd` |
| UI templates and static files | UI `pluginCwd` |

Absolute configured paths are used unchanged. Database files and uploads never resolve from or write into a versioned plugin directory. Use an absolute persistent-volume path for runtime data when the deployment requires one.

No asset configuration is required for the standard BSB registry. Its existing `BADGES.json`, templates, CSS, JavaScript, and images remain under `src/plugins/service-bsb-registry-ui/` and are copied into the built plugin automatically.

`BADGES.json` is generated by `npm run build` before the registry package is compiled. It scans core BSB plugins and workspace plugin manifests, so new repo plugins are added automatically.
BSB's build copies all non-TypeScript files under each `src/plugins/<plugin>` directory into the corresponding built plugin directory.

### Custom registry deployments

This package remains a registry for BSB plugins. Product-specific schemas, records, presentation, and assets must not be added to its defaults.

A separate deployment may supply its own record definitions and UI while retaining the same separation between the event-driven core and its storage backend. Custom record types must be opt-in; with no custom configuration, the registry continues to expose and store only its current BSB plugin model. The exact generic record API should be added when that deployment's schema and versioning requirements are defined, rather than encoding product-specific assumptions here.

## Publishing Plugins

From your plugin project:

```bash
npm run build                    # generates bsb-plugin.json + schemas
npx bsb client publish           # publishes all plugins in the package
```

The CLI reads `bsb-plugin.json` and publishes each plugin entry with its event schemas, config schema, and documentation.

### Organization

Add `bsb.orgId` to your `package.json` to publish under an organization:

```json
{
  "bsb": {
    "orgId": "mycompany"
  }
}
```

| `bsb.orgId` | Plugin ID | Install command |
|---|---|---|
| _(not set)_ | `_/service-my-plugin` | `npx bsb client install service-my-plugin` |
| `mycompany` | `mycompany/service-my-plugin` | `npx bsb client install mycompany/service-my-plugin` |

## Installing Plugins

```bash
npx bsb client list              # list available plugins
npx bsb client search todo       # search by keyword
npx bsb client install myorg/service-demo-todo
```

Installed schemas go to `src/.bsb/schemas/` and generated typed clients to `src/.bsb/clients/`.

## API Tokens

Tokens are stored in the file DB data directory (default `./.temp/data/tokens.json` relative to the service process working directory):

```json
{
  "tokens": [
    {
      "name": "admin",
      "token": "bsb_abc123...",
      "createdAt": "2026-02-13T00:00:00Z",
      "permissions": ["read", "write", "admin"]
    }
  ]
}
```

Generate a token:

```bash
node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log('bsb_' + randomBytes(32).toString('hex'));"
```

## Documentation

Detailed documentation for each plugin and storage backend:

- [service-bsb-registry](https://github.com/BetterCorp/better-service-base/blob/master/plugins/nodejs/bsb-registry/docs/service-bsb-registry.md) -- Core registry (events, storage, auth)
- [service-bsb-registry-ui](https://github.com/BetterCorp/better-service-base/blob/master/plugins/nodejs/bsb-registry/docs/service-bsb-registry-ui.md) -- Web UI and REST API
- [bsb-registry-db-file](https://github.com/BetterCorp/better-service-base/blob/master/plugins/nodejs/bsb-registry/docs/bsb-registry-db-file.md) -- File storage layout and schemas
These docs are used by the BSB Registry.

## Links

- GitHub: `https://github.com/BetterCorp/better-service-base/tree/master/plugins/nodejs/bsb-registry`
- BSB Registry (package): `https://io.bsbcode.dev/packages/nodejs/@bsb/registry`

## License

`AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial`
