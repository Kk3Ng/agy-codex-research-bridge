#!/bin/sh
set -eu
bridge_dir=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
(cd "$bridge_dir" && npm ci --ignore-scripts --no-audit --no-fund)
exec node "$bridge_dir/scripts/setup.ts" "$@"
