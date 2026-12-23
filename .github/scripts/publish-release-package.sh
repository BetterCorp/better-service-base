#!/usr/bin/env bash
set -euo pipefail

id=$1
package="@bsb/$id"
archive="./packages/$id.tgz"
node .github/scripts/node-release.mjs check "$id"
expected=$(node -p 'require(process.argv[1]).integrity' "$archive.json")
if actual=$(npm view "$package@$BSB_VERSION" dist.integrity --prefer-online --registry=https://registry.npmjs.org 2>/dev/null); then
  if [[ "$actual" != "$expected" ]]; then
    echo "Refusing to reuse a different tarball for $package@$BSB_VERSION" >&2
    exit 1
  fi
  echo "Already published with matching integrity: $package@$BSB_VERSION"
else
  npm publish "$archive" --ignore-scripts --tag "$NPM_TAG" --access public --provenance
fi
bash .github/scripts/wait-for-npm-package.sh "$package" "$BSB_VERSION"
test "$(npm view "$package@$BSB_VERSION" dist.integrity --prefer-online --registry=https://registry.npmjs.org)" = "$expected"
