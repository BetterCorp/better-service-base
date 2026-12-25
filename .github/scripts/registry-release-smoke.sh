#!/usr/bin/env bash
set -euo pipefail

image=${1:?expected a local image}
script="$(cd "$(dirname "$0")" && pwd)/registry-release-smoke.mjs"
volume=$(docker volume create)
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -fv "$container" >/dev/null; fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT
args=(--network none -v "$volume:/mnt/temp" -v "$script:/tmp/smoke.mjs:ro")

docker run --rm "${args[@]}" --user node --entrypoint node "$image" /tmp/smoke.mjs seed
container=$(docker run -d "${args[@]}" --health-interval=2s --health-start-period=5s "$image")
for pass in 1 2; do
  if [[ $pass == 2 ]]; then docker restart "$container" >/dev/null; fi
  for attempt in {1..30}; do
    status=$(docker inspect -f '{{.State.Running}} {{.State.Health.Status}}' "$container")
    [[ "$status" == "true healthy" ]] && break
    [[ "$status" == "true starting" ]] || break
    sleep 2
  done
  if [[ "$status" != "true healthy" ]]; then
    echo "Registry did not become healthy ($status)" >&2
    exit 1
  fi
  mode=check
  if [[ $pass == 1 ]]; then mode=publish; fi
  docker exec --user node "$container" node /tmp/smoke.mjs "$mode"
done
