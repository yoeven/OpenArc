#!/bin/sh
# Builds native/windows.m into resources/native/openarc-windows.node (arm64 + x64).
# Node-API is ABI-stable, so any Node's headers work and the binary does not depend on the Electron version.
# Needs the Xcode command line tools. The built file is committed; run this only after editing native/windows.m.
set -e
cd "$(dirname "$0")/.."
INC="$(dirname "$(dirname "$(node -p 'process.execPath')")")/include/node"
[ -f "$INC/node_api.h" ] || { echo "node_api.h not found in $INC" >&2; exit 1; }
mkdir -p resources/native
clang -O2 -fobjc-arc -fvisibility=hidden -arch arm64 -arch x86_64 -mmacosx-version-min=12.0 \
  -DNAPI_VERSION=8 -DNODE_GYP_MODULE_NAME=openarc_windows -I"$INC" \
  -bundle -undefined dynamic_lookup -framework AppKit -framework QuartzCore -framework NaturalLanguage -framework CoreLocation -framework UserNotifications -framework LocalAuthentication -framework Security \
  native/windows.m -o resources/native/openarc-windows.node
codesign --force --sign - resources/native/openarc-windows.node
file resources/native/openarc-windows.node
