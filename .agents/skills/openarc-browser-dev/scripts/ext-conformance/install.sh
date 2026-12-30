#!/bin/sh
# Install only in a stopped, disposable fixture created by openarc.sh or node fixture.mjs create <kind>.
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
exec node "$HERE/fixture.mjs" install "${2:-ext}" "$1"
