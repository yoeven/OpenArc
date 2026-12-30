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
# macOS 26 and later put artwork of 32 px and less on a grey plate. Without it they scale the 64 px size.
rm "$set_dir"/icon_16x16*.png "$set_dir"/icon_32x32.png
iconutil -c icns "$set_dir" -o build/icon.icns
rm -rf "$set_dir"
echo "wrote build/icon.icns"
