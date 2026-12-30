#!/bin/bash
# Explicitly visible development window. Use bg-instance.mjs directly for background checks.
# Usage: test-instance.sh start [cdp-port] [new-profile]
#        test-instance.sh stop <cdp-port> [profile]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
mode=${1:-start}
port=${2:-9333}
if [[ "$mode" == stop ]]; then
  [[ -n "${2:-}" ]] || { echo 'Specify your visible test port.' >&2; exit 2; }
  exec node "$here/bg-instance.mjs" stop-visible "$port" "${3:-}"
fi
[[ "$mode" == start ]] || { echo 'Choose start or stop.' >&2; exit 2; }
profile=${3:-"$(mktemp -d /tmp/oa-visible.XXXXXXXX)/profile"}
node "$here/test-profile.mjs" "$profile"
if [[ -e "$profile" && ( ! -d "$profile" || -n "$(ls -A "$profile")" ) ]]; then
  echo 'Choose a new, empty test profile.' >&2
  exit 2
fi
inspect=${OA_INSPECT:-$(node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close() })')}
unset ELECTRON_RENDERER_URL
node "$here/bg-instance.mjs" start-visible "$port" "$inspect" "$profile"
echo "Profile $profile"
for _ in {1..60}; do
  if OA_PROFILE="$profile" OA_PORT="$port" node "$here/cdp-eval.mjs" view=shell '!!window.openarc' 2>/dev/null | grep -qx true; then
    echo "ready on $port (log $profile/visible.log)"
    exit 0
  fi
  sleep 0.25
done
node "$here/bg-instance.mjs" stop-visible "$port" "$profile"
echo "Instance did not start. See $profile/visible.log" >&2
exit 1
