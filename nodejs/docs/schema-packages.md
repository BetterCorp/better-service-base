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

Use the BSB-owned `pveOverridable` helper on each scalar field a deployment
may change. Build the runtime export and the pinned document from the same
schema. A provider does not know the final mount point.

```ts
import { pveOverridable } from '@bsb/base';
import * as av from 'anyvali';

export const StandardConfigSchema = av.object({
  enabled: pveOverridable(av.bool().default(true)),
});
const manifest = {
  formatVersion: 1,
  schemas: [{ name: 'StandardConfigSchema', document: StandardConfigSchema.export('portable') }],
};
```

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
            "enabled": { "kind": "bool", "default": true, "metadata": { "bsb.pveOverridable": true } }
          },
          "required": [],
          "unknownKeys": "strip"
        },
        "definitions": {},
        "extensions": {}
      }
    }
  ]
}
```

The root can be an object or an optional object. Portable wrappers use
`schema` and extended wrappers use `inner`. Preserve the original wrapper
and its default when composing. Each schema entry has only `name` and
`document`. Old named path exports and document override lists are rejected.

## Project selection

Add this field to the **consuming project's** package.json. Pin the actual
installed version and lowercase SHA-256 of the reviewed file bytes. The
digest below applies only to the example above.

```json
{
  "bsb": {
    "schemaPackages": [
      {
        "package": "@example/settings",
        "version": "1.2.3",
        "sha256": "85b2bc704b4a2349c6535a8d3e7ef5b80ee057264a0a2d2f8d9a42678b1467cc",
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

Use a named import in the plugin entry file. Supply the selected schema
directly or mount it under explicit object properties. This example reuses
the same provider at two different paths.

```ts
import { createConfigSchema } from '@bsb/base';
import * as av from 'anyvali';
import { StandardConfigSchema as Settings } from '@example/settings';

const ServiceConfig = av.object({
  first: Settings,
  extra: av.optional(av.object({ second: Settings })),
});
export const Config = createConfigSchema({
  name: 'Example',
  description: 'Example service',
}, ServiceConfig);

export class Plugin {
  static Config = Config;
}
```

The final config permits only `first.enabled` and `extra.second.enabled`,
subject to explicit Vault deployment consent. Named aliases, explicit
top-level constants and nested object, optional and nullable constructors
are supported. Computed keys and spreads on mount paths, provider factories, namespace or
default provider imports and provider references in events are rejected.
Source extraction reads the pinned JSON. Regular execution still needs the
matching runtime export.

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

## String fragments for config fields

Use the same AnyVali major version in the application, BSB and every
provider that shares runtime schema objects. For BSB 10, update those
packages to AnyVali 2 together. A successful JSON extraction can still
leave incompatible TypeScript types if a provider installs AnyVali 1.

Publish a string validator separately from the format 1 object file. Older
extractors check every entry in the object file, including unselected entries.
Keep that file unchanged. Generate the fragment from the same unmarked
AnyVali validator that the package exports at runtime.

```ts
export const IdentifierSchema = av.string().pattern('^[a-z]{6}$');
const manifest = {
  formatVersion: 1,
  fragments: [{ name: 'IdentifierSchema', document: IdentifierSchema.export('portable') }],
};
```

Ship the UTF-8 JSON as `bsb/config-fragments.json` and map
`"./bsb/config-fragments.json"` to itself in the package's `exports`.
Only portable string roots with a checked pattern are accepted. Omit
metadata, references, defaults and transforms. Definitions and extensions
must be absent or empty. The same file, package identity and cache checks
apply to both manifests. Use distinct export names and one exact installed
version when selecting both from one package. Each plugin can expand at
most 1 MiB of package schema expressions, counting every mount of shared
constants and object schemas.

Upgrade the extractor first. Then add a pin to the consuming project's
`package.json`, replacing the placeholder with the lowercase SHA-256 of
the exact installed file bytes.

```json
{
  "bsb": {
    "schemaFragments": [
      {
        "package": "@example/identifiers",
        "version": "1.2.3",
        "sha256": "<64 lowercase hex characters>",
        "fragments": ["IdentifierSchema"]
      }
    ]
  }
}
```

```ts
import { createConfigSchema, pveOverridable } from '@bsb/base';
import * as av from 'anyvali';
import { IdentifierSchema as Id } from '@example/identifiers';

export const Config = createConfigSchema({ name: 'Planets' }, av.object({
  planetId: pveOverridable(Id),
  moonId: av.optional(av.nullable(Id)),
  neighbours: av.array(Id).maxItems(10).default([]),
  origin: av.optional(av.object({ id: Id }).unknownKeys('reject')),
  moons: av.array(av.object({ id: Id }, { unknownKeys: 'reject' })).maxItems(3).default([]),
}));
```

Only `planetId` is eligible for a deployment override. Vault still requires
explicit profile consent. For array elements use the named fragment directly
or an inline AnyVali object with explicit fields. Within an element, mount
fragments directly or through optional and nullable wrappers, including
inside nested inline objects. Keep package object schemas, shared schema
aliases, nested fragment arrays and override markers outside these elements.

Both strict forms above preserve `unknownKeys: 'reject'` in the exported
schema. Use one form per object with a literal mode. AnyVali 2.0.1 passes
the outer object's policy to its children during parsing. A default root
strips extra keys even on strict children. Set `.unknownKeys('reject')` on
the root to reject extra keys in wrapped objects. Union variants and
intersection members start with their own policies.

Each of `minItems` and `maxItems` accepts one decimal integer literal from
0 through 10,000, at most once. Plain arrays retain the runtime schema's
unbounded length. A final `default([])` requires a minimum
of zero. Arrays, their elements and objects cannot be marked. Fragments
cannot be used in events, arbitrary calls or as whole config schemas.
Verify runtime and extracted validation agree before publishing a provider.
