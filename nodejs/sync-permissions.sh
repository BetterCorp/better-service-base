#!/bin/sh

# Copyright (C) 2024-2026 BetterCorp (PTY) Ltd
#
# SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
#
# See LICENSE for details.

if [ "$(id -u)" != "0" ]; then
  printf '%s\n' 'BSB permission sync must run as root' >&2
  exit 1
fi

RAW_PLUGIN_DIRS="${BSB_PLUGIN_DIRS:-${BSB_PLUGINS_DIR:-${BSB_PLUGIN_DIR:-}}}"
RAW_WRITABLE_PATHS="/home/bsb/.bsb${BSB_WRITABLE_PATHS:+,$BSB_WRITABLE_PATHS}"

is_writable_dir() {
  DIR="$1"
  TEST_FILE="$DIR/.bsb-write-test-$$"
  printf 'BSB entrypoint: write probe %s\n' "$DIR"
  if ( : > "$TEST_FILE" ) 2>/dev/null; then
    printf 'BSB entrypoint: remove write probe %s\n' "$DIR"
    rm -f "$TEST_FILE" 2>/dev/null || true
    return 0
  fi
  return 1
}

printf '%s\n' 'BSB entrypoint: chown /home/bsb'
chown -R node:node /home/bsb
if [ -n "$RAW_PLUGIN_DIRS" ]; then
  OLDIFS="$IFS"
  IFS=","
  for DIR in $RAW_PLUGIN_DIRS; do
    DIR=$(echo "$DIR" | xargs)
    [ -z "$DIR" ] && continue
    if is_writable_dir "$DIR"; then
      printf 'BSB entrypoint: chown %s\n' "$DIR"
      chown -R node:node "$DIR" || true
    else
      echo "BSB plugin dir is read-only; skipping ownership fix: $DIR"
    fi
  done
  IFS="$OLDIFS"
fi
if [ -n "$RAW_WRITABLE_PATHS" ]; then
  OLDIFS="$IFS"
  IFS=","
  for DIR in $RAW_WRITABLE_PATHS; do
    DIR=$(echo "$DIR" | xargs)
    [ -z "$DIR" ] && continue
    printf 'BSB entrypoint: mkdir %s\n' "$DIR"
    mkdir -p "$DIR" || true
    printf 'BSB entrypoint: chown %s\n' "$DIR"
    chown -R node:node "$DIR" || true
  done
  IFS="$OLDIFS"
fi
printf '%s\n' 'BSB entrypoint: chown /mnt/temp'
chown -R node:node /mnt/temp || true

printf '%s\n' 'BSB entrypoint: chmod d /home/bsb'
find /home/bsb -type d -exec chmod 550 {} + 2>/dev/null || true
printf '%s\n' 'BSB entrypoint: chmod f /home/bsb'
find /home/bsb -type f -exec chmod 440 {} + 2>/dev/null || true
printf '%s\n' 'BSB entrypoint: chmod /home/bsb/entrypoint.sh'
chmod 550 /home/bsb/entrypoint.sh || true
printf '%s\n' 'BSB entrypoint: chmod /home/bsb/sync-permissions.sh'
chmod 550 /home/bsb/sync-permissions.sh || true
printf '%s\n' 'BSB entrypoint: check /home/bsb/sec-config.yaml'
if [ -f /home/bsb/sec-config.yaml ]; then
  printf '%s\n' 'BSB entrypoint: chmod /home/bsb/sec-config.yaml'
  chmod 400 /home/bsb/sec-config.yaml || true
fi

printf '%s\n' 'BSB entrypoint: chmod d /mnt/temp'
find /mnt/temp -type d -exec chmod 770 {} + 2>/dev/null || true
printf '%s\n' 'BSB entrypoint: chmod f /mnt/temp'
find /mnt/temp -type f -exec chmod 660 {} + 2>/dev/null || true
if [ -n "$RAW_WRITABLE_PATHS" ]; then
  OLDIFS="$IFS"
  IFS=","
  for DIR in $RAW_WRITABLE_PATHS; do
    DIR=$(echo "$DIR" | xargs)
    [ -z "$DIR" ] && continue
    printf 'BSB entrypoint: chmod d %s\n' "$DIR"
    find "$DIR" -type d -exec chmod 770 {} + 2>/dev/null || true
    printf 'BSB entrypoint: chmod f %s\n' "$DIR"
    find "$DIR" -type f -exec chmod 660 {} + 2>/dev/null || true
  done
  IFS="$OLDIFS"
fi

if [ -n "$RAW_PLUGIN_DIRS" ]; then
  OLDIFS="$IFS"
  IFS=","
  for DIR in $RAW_PLUGIN_DIRS; do
    DIR=$(echo "$DIR" | xargs)
    [ -z "$DIR" ] && continue
    if is_writable_dir "$DIR"; then
      printf 'BSB entrypoint: chmod d %s\n' "$DIR"
      find "$DIR" -type d -exec chmod 550 {} + 2>/dev/null || true
      printf 'BSB entrypoint: chmod f %s\n' "$DIR"
      find "$DIR" -type f -exec chmod 440 {} + 2>/dev/null || true
    else
      echo "BSB plugin dir is read-only; skipping permission fix: $DIR"
    fi
  done
  IFS="$OLDIFS"
fi

printf '%s\n' 'BSB permission sync complete'
