# Pinned package config schemas for Node.js

External plugins can keep ordinary named imports when a provider publishes the
matching config schema as data. The project selects the provider explicitly.
During **source extraction**, BSB reads two installed JSON files, substitutes
the selected data into the temporary module and validates that module using
the usual rules. The provider's JavaScript entry point is never resolved or
loaded by this mechanism. BSB still runs its own schema helpers and the
validated plugin declarations. Compilation, runtime imports and the separate
compiled plugin metadata step are unchanged.

## Provider contract, format 1

For the proposed BetterPortal companion, keep the existing public schema and
override list exports in `@betterportal/plugin-bsb`. Generate the document from
the same schema using `schema.export('extended')`, and the optional path list
from the same data used at runtime. Use the actual public names verbatim. The
names, version and fields below are synthetic examples.

Ship `bsb/config-schemas.json` in the npm package and add this exact entry to
the existing `exports` object, alongside the normal runtime exports.

```json
{
  "./bsb/config-schemas.json": "./bsb/config-schemas.json"
}
```

The example file uses UTF-8, LF line endings and one final newline.

```json
{
  "formatVersion": 1,
  "schemas": [
    {
      "name": "StandardConfigSchema",
      "document": {
        "anyvaliVersion": "1.0",
        "schemaVersion": "1.1",
        "root": {
          "kind": "object",
          "properties": {
            "enabled": { "kind": "bool", "default": true }
          },
          "required": [],
          "unknownKeys": "strip"
        },
        "definitions": {},
        "extensions": {}
      },
      "envOverridePaths": {
        "name": "StandardEnvOverridePaths",
        "paths": ["enabled"]
      }
    }
  ]
}
```

Each schema and path list needs a distinct export name. Config documents must
use AnyVali 1.0 / schema 1.1 with an object root or a single optional root
whose `inner` is an object. Override paths start at the object. BSB preserves
the wrapper and its default and checks the full selected document with
`assertSafeSchemaDocument` before hydration through `importPortableSchema`.
Override metadata belongs only in the optional named sibling shown above.
Omit it if there is no corresponding runtime export. Paths are distinct,
dot-separated property names up to 256 characters long. They must reach
a string, bool, int32, number or enum through object properties. Optional
and nullable wrappers are supported. Names and path segments use ASCII
letters, digits and underscores, start with a letter or underscore, and
are at most 128 characters. BSB reserves `default`, `constructor`,
`prototype` and `__proto__`. Lists contain 1–128 entries.

### BetterPortal preview paths

For `@betterportal/plugin-bsb`, the named `BetterPortalPreviewOverridePaths`
export refers to the service root. Bind the selected schema as the explicit
`betterportal` property of the service schema, inline or in a top-level
constant. Use explicit properties for neighboring settings. For example,

```ts
import * as av from 'anyvali';

const ServiceConfig = av.object({ betterportal: Settings });
```

The root can also use a named `object` import from `anyvali` (including an
alias) or `bsb.object` from the named BSB import. The reader checks the three paths below against
the nested schema and the extractor requires the matching property binding.

- `betterportal.controlPlaneUrl`
- `betterportal.serviceApiKey`
- `betterportal.previewConfigKey`

The metadata keeps the full paths. No other property gains an override.
Other named path lists are checked directly against their own schema.

## Project selection

Add this field to the **consuming project's** package.json. Pin the actual
installed version and lowercase SHA-256 of the reviewed file bytes. The
digest below applies only to the example above.

```json
{
  "bsb": {
    "schemaPackages": [
      {
        "package": "@betterportal/plugin-bsb",
        "version": "1.2.3",
        "sha256": "8a32406b91a65e45b1ee53063abe0559692ab8964eaa24400770789acfde5ed5",
        "schemas": ["StandardConfigSchema"]
      }
    ]
  }
}
```

Use one entry per package and list only the schema exports needed. Each
provider must be directly installed under the project’s `node_modules`.
Format 1 accepts scoped or unscoped lowercase package names with letters,
digits, hyphens and underscores. Pin an exact `X.Y.Z` version, optionally
followed by `-alpha.N`, `-beta.N`, `-rc.N` or `-dev.N`. Each number must be
zero or a positive integer without leading zeros. Build metadata is unsupported.
BSB checks the installed package name, version and literal JSON export.
Both JSON files must be regular files of at most 1 MiB. Linked packages,
alternative targets, conditional exports for the data file, URLs and
user-supplied paths are unsupported.

## Plugin source

In `src/plugins/<id>/index.ts`, keep the provider import and bind the config
through an explicit top-level constant and static plugin property.

```ts
import { createConfigSchema } from '@bsb/base';
import { StandardConfigSchema, StandardEnvOverridePaths } from '@betterportal/plugin-bsb';

export const Config = createConfigSchema({
  name: 'Example',
  description: 'Example service',
  envOverridePaths: StandardEnvOverridePaths,
}, StandardConfigSchema);

export class Plugin {
  static Config = Config;
}
```

Named aliases work. Use direct identifiers and explicit metadata properties.
Omitting the metadata property leaves overrides undeclared. When supplied,
the path list must come from the same selected schema. The usual exporter
sets `configSchema.extensions.bsb.envOverridePaths`. The app still controls
whether deployment overrides are enabled. Factories, namespace or default
imports, re-exports, spreads, event schemas from the provider and transitive
package bindings are outside this contract. A provider with a different
runtime API needs a companion API change. Extraction never falls back to
running the provider.

BSB checks pins before using cached results. The project's package.json,
the selected providers' package.json files and their schema bytes contribute
to the incremental schema hash. Updating a provider requires a reviewed pin
update. Development mode watches the project package.json and continues to
ignore node_modules. Restart or rebuild to check an installation changed
without editing the project.

Before releasing a companion, compare exported config, omitted defaults,
explicit false and zero values, nested fields and override paths with the
runtime schema. Verify source extraction with a JSON-only installation
fixture and check that project builds regenerate after a pin update.
