#!/usr/bin/env bash
# Runs the project's own commands in a container, away from credentials.
# Use: sandbox.sh setup|test <folder>. Only setup has network access.
set -euo pipefail

image={{image}}
setup={{setup}}
test={{test}}
settings=({{env}})

case "$1" in
  setup) command=$setup network=() ;;
  test) command=$test network=(--network none) ;;
  *) exit 2 ;;
esac
[ -n "$command" ] || exit 0

exec timeout --kill-after=30 {{testMinutes}}m docker run --rm --init --user "$(id -u):$(id -g)" \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 1024 "${network[@]}" \
  --mount "type=bind,source=$2,target=/work" --workdir /work \
  -e HOME=/tmp -e LANG=C.UTF-8 "${settings[@]}" "$image" sh -c "$command"
