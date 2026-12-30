#!/bin/sh
# Usage: [OA_EXT=ext|ext-min] chrome-truth.sh <path to Google Chrome for Testing binary> <new profile-dir or -> <unused CDP port>
# No --window-size. It changes every window created by an extension.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
[ "$#" = 3 ] && [ -n "$2" ] || exit 2
case "${OA_EXT:-ext}" in ext|ext-min) ;; *) echo "Unknown Chrome fixture" >&2; exit 2 ;; esac
requested=$2
if [ "$requested" = - ]; then requested=''; fi
binary=$(node "$HERE/fixture.mjs" chrome-binary "$1")
profile=$(node "$HERE/fixture.mjs" chrome "$3" "$requested")
: "${profile:?Missing Chrome fixture profile}"
echo "Chrome for Testing fixture $profile"
exec "$binary" --headless=new --use-mock-keychain --password-store=basic --oa-isolated-test --user-data-dir="$profile" --remote-debugging-port="$3" --load-extension="$HERE/${OA_EXT:-ext}" \
  --no-first-run --no-default-browser-check --mute-audio --disable-background-networking about:blank > "$profile/browser.log" 2>&1
