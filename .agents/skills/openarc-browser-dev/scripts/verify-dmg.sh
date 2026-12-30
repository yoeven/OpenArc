#!/bin/bash
# Run only on trusted artifacts produced by the matching checkout.
set -euo pipefail
scripts=$(cd "$(dirname "$0")" && pwd -P)
version=$(node -p 'require("./package.json").version')
downloads=$(cd "${1:?Specify a verified beta downloads directory}" && pwd -P)
arch=$(uname -m)
case "$arch" in
  arm64) label=Apple-Silicon; export OA_VERIFY_ARCH=arm64 ;;
  x86_64) label=Intel; export OA_VERIFY_ARCH=x64 ;;
  *) exit 1 ;;
esac
(cd "$downloads" && shasum -a 256 -c SHA256SUMS.txt)
image="$downloads/OpenArc-$version-$label.dmg"
codesign --verify --strict "$image"
hdiutil verify "$image"
work=$(mktemp -d "${TMPDIR:-/tmp}/openarc-install.XXXXXXXX")
mount="$work/volume"
app="$work/OpenArc.app"
mkdir "$mount"
attached=0
cleanup() {
  if [[ $attached == 1 ]]; then
    diskutil eject "$mount" || return 1
  fi
  # Never recurse through the mount point, even after a failed attach.
  rmdir "$mount" || return 1
  if [[ -d "$app" ]]; then
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$app" || true
    rm -rf "$app"
  fi
  rmdir "$work"
}
trap cleanup EXIT
if diskutil image attach --help 2>/dev/null | grep -q -- --mountPoint; then
  diskutil image attach --readOnly --nobrowse --mountPoint "$mount" "$image"
else
  hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount" "$image"
fi
attached=1
ditto "$mount/OpenArc.app" "$app"
diskutil eject "$mount"
attached=0
lipo "$app/Contents/MacOS/OpenArc" -verify_arch "$arch"
codesign --verify --deep --strict "$app"
export OA_VERIFY_BETA="$version"
node "$scripts/packaged-sites.mjs" "$app" --local-setup
node "$scripts/packaged-sites.mjs" "$app" --local-files
