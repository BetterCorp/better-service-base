#!/usr/bin/env bash
set -euo pipefail

package="$1"
version="$2"
deadline=$((SECONDS + 300))

# npm can serve package metadata before the corresponding tarball is downloadable.
while (( SECONDS < deadline )); do
  if tarball=$(npm view "$package@$version" dist.tarball --registry=https://registry.npmjs.org \
    --prefer-online --fetch-retries=0 --fetch-timeout=10000 2>/dev/null) &&
    [[ -n "$tarball" ]] &&
    curl --fail --location --head --silent --show-error --output /dev/null --max-time 10 "$tarball"; then
    exit 0
  fi
  sleep 10
done

printf 'npm tarball for %s@%s did not become available within five minutes\n' "$package" "$version" >&2
exit 1
