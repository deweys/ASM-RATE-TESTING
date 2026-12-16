#!/bin/sh
# Volumes on most PaaS mount root-owned; fix ownership, then drop to the unprivileged node user.
set -e
if [ -n "$DATA_DIR" ]; then
  mkdir -p "$DATA_DIR"
  chown node:node "$DATA_DIR"
fi
exec su-exec node "$@"
