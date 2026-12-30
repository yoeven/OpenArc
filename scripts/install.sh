#!/bin/bash
# Installs or updates OpenArc from its newest GitHub release. The README has the command.
# Files that Terminal downloads carry no quarantine mark, so macOS doesn't stop the DMG or the app. The SHA-256 is checked instead.
# OPENARC_INSTALL_DIR picks another folder than Applications.
set -euo pipefail

project=https://github.com/yoeven/OpenArc
work=
mounted=
new=
old=
app=

say() { printf '%s\n' "$*"; }
fail() { say "$*" >&2; exit 1; }
fetch() { curl -fL --connect-timeout 20 --speed-limit 1000 --speed-time 30 "$@"; }

cleanup() {
  set +e
  [ -n "$mounted" ] && { hdiutil detach -quiet "$mounted" 2>/dev/null || hdiutil detach -quiet -force "$mounted" 2>/dev/null; }
  # Interrupted between the two renames
  [ -n "$old" ] && [ -d "$old" ] && [ ! -e "$app" ] && mv "$old" "$app"
  [ -n "$new" ] && rm -rf "$new"
  [ -n "$work" ] && rm -rf "$work"
}

# Bash reads the whole function before running it, so a download that stops halfway does nothing.
main() {
  local macos arch tag name expected actual dir
  [ "$(uname -s)" = Darwin ] || fail 'OpenArc needs a Mac.'
  macos=$(sw_vers -productVersion)
  [ "${macos%%.*}" -ge 13 ] || fail 'OpenArc needs macOS 13 or later.'
  # uname reports Intel in a Terminal that runs under Rosetta.
  arch=Intel
  if [ "$(sysctl -in hw.optional.arm64)" = 1 ]; then arch=Apple-Silicon; fi

  dir=${OPENARC_INSTALL_DIR:-/Applications}
  if [ -z "${OPENARC_INSTALL_DIR:-}" ] && [ ! -w "$dir" ]; then dir=$HOME/Applications; fi
  mkdir -p "$dir"
  app=$dir/OpenArc.app
  is_open() { pgrep -f "^$app/Contents/MacOS/OpenArc( |\$)" >/dev/null; }
  if is_open; then fail 'Quit OpenArc first, then run this again.'; fi

  trap cleanup EXIT
  trap 'exit 130' INT TERM HUP
  work=$(mktemp -d)

  # Betas are pre-releases, which GitHub's "latest" address leaves out.
  fetch -sS -o "$work/releases" "https://api.github.com/repos/${project#https://github.com/}/releases?per_page=20" || fail "OpenArc's releases couldn't be read. Check your connection and try again."
  tag=$({ grep -oE '"tag_name": *"v[0-9]+\.[0-9]+\.[0-9]+"' "$work/releases" || true; } | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | sort -V | tail -1) || true
  [ -n "$tag" ] || fail 'No OpenArc release was found.'
  name=OpenArc-$tag-$arch.dmg

  say "Downloading OpenArc $tag for $([ $arch = Intel ] && echo Intel || echo 'Apple Silicon')…"
  fetch -sS -o "$work/sums" "$project/releases/download/v$tag/SHA256SUMS.txt" || fail "The release has no checksums, so nothing was installed."
  fetch --progress-bar -o "$work/$name" "$project/releases/download/v$tag/$name" || fail "The download didn't finish, so nothing was installed. Try again."
  expected=$(awk -v name="$name" '$2 == name { print $1 }' "$work/sums")
  actual=$(shasum -a 256 "$work/$name" | awk '{ print $1 }')
  [ -n "$expected" ] && [ "$expected" = "$actual" ] || fail "The download doesn't match its checksum, so nothing was installed."

  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$work/volume" "$work/$name" || fail "The disk image couldn't be opened, so nothing was installed."
  mounted=$work/volume
  # Check the copy beside the old app before replacing anything.
  new=$dir/.OpenArc-new.$$.app
  ditto --noqtn "$mounted/OpenArc.app" "$new" || fail "OpenArc couldn't be copied to $dir, so nothing was installed."
  codesign --verify --deep --strict "$new" 2>/dev/null || fail "The app's signature is damaged, so nothing was installed."

  if is_open; then fail 'OpenArc was opened during the download, so nothing was installed. Quit it and run this again.'; fi
  if [ -e "$app" ]; then
    old=$dir/.OpenArc-old.$$.app
    mv "$app" "$old" || fail "macOS didn't let Terminal replace OpenArc. Allow Terminal in System Settings > Privacy & Security > App Management, then run this again."
  fi
  mv "$new" "$app" || fail "OpenArc couldn't be installed. Any version you had is back in place."
  if [ -n "$old" ]; then rm -rf "$old"; fi

  say "OpenArc $tag is in $dir. Opening it…"
  say 'When macOS asks about "OpenArc Safe Storage", choose Always Allow.'
  open "$app"
}

main "$@"
