#!/bin/sh
set -eu
exec 9>/app-lock/instance.lock
if ! flock -n 9; then
  echo "Another pinning app instance holds the lock" >&2
  exit 1
fi
exec "$@"
