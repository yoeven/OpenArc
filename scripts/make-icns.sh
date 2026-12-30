#!/bin/bash
# Builds build/icon.icns from build/icon.png using macOS sips and iconutil.
set -euo pipefail
cd "$(dirname "$0")/.."
src=build/icon.png
set_dir=build/icon.iconset
rm -rf "$set_dir" && mkdir -p "$set_dir"
for s in 16 32 128 256 512; do
  sips -z $s $s "$src" --out "$set_dir/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  sips -z $d $d "$src" --out "$set_dir/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$set_dir" -o build/icon.icns
rm -rf "$set_dir"
echo "wrote build/icon.icns"
