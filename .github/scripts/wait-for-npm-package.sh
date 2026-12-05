#!/usr/bin/env bash
set -euo pipefail

package="$1"
version="$2"
tarball="https://registry.npmjs.org/$package/-/${package##*/}-$version.tgz"

# npm can serve package metadata before the corresponding tarball is downloadable.
curl --fail --location --head --silent --show-error --output /dev/null \
  --retry 30 --retry-all-errors --retry-delay 10 --retry-max-time 300 --max-time 10 \
  "$tarball"
