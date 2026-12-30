#!/bin/sh
# Usage: [OA_EXT=ext|ext-mv2|ext-min|ext-active|ext-control] sh openarc.sh [test-name-regex] [skip-regex]
# NOBUILD=1 skips the build. OA_KEEP_OPEN=1 leaves the fixture running for NORESTART=1 OA_PROFILE=<printed profile>.
# ONLY=proxy,downloads runs selected ext-control cases. Results and Downloads stay in the unique test profile.
# OA_DOWNLOAD_GC=1 ONLY=downloads OA_EXT=ext-control forces collection during each hidden page load.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
EXT="${OA_EXT:-ext}"
if [ "${OA_DOWNLOAD_GC:-}" = 1 ]; then
  if [ "$EXT" != ext-control ] || [ "${ONLY:-}" != downloads ] || [ -n "${NORESTART:-}${OA_KEEP_OPEN:-}" ]; then
    echo 'Download collection requires a fresh, disposable ext-control fixture with ONLY=downloads.' >&2
    exit 2
  fi
fi
case "$EXT" in
  ext)         CDP=9487; INSPECT=9488 ;;
  ext-mv2)     CDP=9491; INSPECT=9492 ;;
  ext-min)     CDP=9493; INSPECT=9494 ;;
  ext-active)  CDP=9497; INSPECT=9498 ;;
  ext-control) CDP=9501; INSPECT=9502 ;;
  *) echo "Unknown extension fixture" >&2; exit 2 ;;
esac
. "$HERE/instance.sh"
OUT="$RESULTS/openarc-${EXT}.json"
case "$EXT" in
  ext-min)
    node "$HERE/min.mjs" "$CDP" "$OUT" "$INSPECT"
    major=$(OA_INSPECT="$INSPECT" node "$HERE/../main-eval.mjs" 'return parseInt(process.versions.chrome, 10)')
    node "$HERE/min.mjs" --diff "$HERE/chrome-152-min.json" "$OUT" "$major" ;;
  ext-active)
    node "$HERE/active.mjs" openarc "$CDP" "$OUT" "$INSPECT"
    node "$HERE/active.mjs" --diff "$HERE/chrome-152-active.json" "$OUT" ;;
  ext-control)
    if [ "${OA_DOWNLOAD_GC:-}" = 1 ]; then
      test "$(OA_INSPECT="$INSPECT" node "$HERE/../main-eval.mjs" "$(cat "$HERE/download-collection.cjs")")" = true
    fi
    node "$HERE/control.mjs" openarc "$CDP" "$OUT"
    if [ "${OA_DOWNLOAD_GC:-}" = 1 ]; then
      count=$(OA_INSPECT="$INSPECT" node "$HERE/../main-eval.mjs" 'return globalThis.downloadCollections')
      echo "Confirmed $count collections during download startup"
      test "$count" -ge 15
    fi
    node "$HERE/control.mjs" --diff "$HERE/chrome-152-control.json" "$OUT" ;;
  *)
    if [ "$EXT" = ext ]; then OUT="$RESULTS/openarc.json"; fi
    node "$HERE/run.mjs" "$CDP" "$OUT" "${1:-}" "${2:-}" ;;
esac
