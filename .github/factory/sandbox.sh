#!/usr/bin/env bash
# Runs the project's own commands in a container, away from credentials.
# Use: sandbox.sh setup|test <folder>. Only setup has network access.
set -euo pipefail

image='node:22'
setup='set -e
npm ci
curl -sfL -o node_modules/.bin/jq https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-linux-amd64
echo "5942c9b0934e510ee61eb3e30273f1b3fe2590df93933a93d7c58b81d19c8ff5  node_modules/.bin/jq" | sha256sum -c -
chmod +x node_modules/.bin/jq
'
test='npm test'
settings=()

case "$1" in
  setup) command=$setup network=() ;;
  test) command=$test network=(--network none) ;;
  *) exit 2 ;;
esac
[ -n "$command" ] || exit 0

exec timeout --kill-after=30 10m docker run --rm --init --user "$(id -u):$(id -g)" \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 1024 "${network[@]}" \
  --mount "type=bind,source=$2,target=/work" --workdir /work \
  -e HOME=/tmp -e LANG=C.UTF-8 "${settings[@]}" "$image" sh -c "$command"
