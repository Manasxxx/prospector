#!/bin/bash
# Keeps Prospector up to date on a Mac.
#   install  download the latest version to ~/Prospector/extension and check GitHub for a new one every 15 minutes
#   run      one check (what the scheduled job runs)
#   remove   stop the checks; the extension folder stays
# Chrome then reloads the extension by itself once no Prospector popup or page is open (bg.js checkFiles).
# Every release must raise "version" in manifest.json: that is what both sides compare.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
REPO="${PROSPECTOR_REPO:-Manasxxx/prospector}" BRANCH="${PROSPECTOR_BRANCH:-main}"
DIR="${PROSPECTOR_DIR:-$HOME/Prospector}"
EXT="$DIR/extension" LOG="$DIR/update.log" LABEL=io.github.prospector.autoupdate
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

log() { mkdir -p "$DIR"; printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG"; }
version() { sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1; }
local_version() { [ -f "$EXT/manifest.json" ] && version <"$EXT/manifest.json" || true; }
remote_version() { curl -fsSL --max-time 30 "https://raw.githubusercontent.com/$REPO/$BRANCH/manifest.json" 2>/dev/null | version; }

# Downloads the branch and swaps it in as one folder, so Chrome never sees half old, half new files.
fetch() {
  local tmp src
  mkdir -p "$DIR"
  tmp=$(mktemp -d "$DIR/.download.XXXXXX")
  if ! curl -fsSL --max-time 120 "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" | tar -xzf - -C "$tmp"; then
    rm -rf "$tmp"; log "download failed"; return 1
  fi
  src=$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -1)
  if [ -z "$src" ] || [ -z "$(version 2>/dev/null <"$src/manifest.json")" ]; then
    rm -rf "$tmp"; log "download has no valid manifest.json"; return 1
  fi
  rm -rf "$src/test" "$src/dist" "$src/.claude" "$src/.github"
  rm -rf "$DIR/.old"
  [ -d "$EXT" ] && mv "$EXT" "$DIR/.old"
  if ! mv "$src" "$EXT"; then
    [ -d "$DIR/.old" ] && mv "$DIR/.old" "$EXT"
    rm -rf "$tmp"; log "could not replace $EXT"; return 1
  fi
  rm -rf "$tmp" "$DIR/.old"
}

run() {
  local have want
  have=$(local_version)
  want=$(remote_version || true)
  [ -n "$want" ] || return 0   # offline or asleep: try again next time
  [ "$have" = "$want" ] && return 0
  fetch && log "updated ${have:-nothing} -> $want"
}

install() {
  fetch
  log "installed $(local_version)"
  echo "Prospector $(local_version) is in $EXT"
  if command -v launchctl >/dev/null && [ "$(uname)" = Darwin ]; then
    mkdir -p "$(dirname "$PLIST")"
    cat >"$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$EXT/tools/mac-autoupdate.sh</string><string>run</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PROSPECTOR_DIR</key><string>$DIR</string><key>PROSPECTOR_REPO</key><string>$REPO</string><key>PROSPECTOR_BRANCH</key><string>$BRANCH</string></dict>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PL
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load -w "$PLIST"
    echo "Checks for updates every 15 minutes. Log: $LOG"
    printf %s "$EXT" | pbcopy 2>/dev/null && echo "The folder path is on your clipboard."
  else
    echo "Not a Mac: schedule '$EXT/tools/mac-autoupdate.sh run' yourself."
  fi
  cat <<TXT

Once, in Chrome: open chrome://extensions, turn on Developer mode, click "Load unpacked",
press Cmd+Shift+G, paste the folder path and choose it. Remove any older copy of Prospector there.
From then on, new versions install themselves.
TXT
}

remove() {
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Automatic updates stopped. The extension stays in $EXT."
}

case "${1:-}" in
  install) install ;;
  run) run ;;
  remove) remove ;;
  *) echo "usage: $0 install|run|remove" >&2; exit 2 ;;
esac
