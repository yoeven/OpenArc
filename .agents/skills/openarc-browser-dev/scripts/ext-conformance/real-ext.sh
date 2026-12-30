#!/bin/sh
# Usage: [NOBUILD=1] sh real-ext.sh <id>[,<id>…]
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
node -e "if (!/^[a-p]{32}(,[a-p]{32})*$/.test(process.argv[1])) throw Error('Expected Web Store extension IDs')" -- "${1:-}"
EXT=ext
CDP=9495
INSPECT=9496
NORESTART=
. "$HERE/instance.sh"
node "$HERE/real-ext.mjs" "$CDP" "$INSPECT" "$PROFILE" "$RESULTS/real-ext.json" "$1"
