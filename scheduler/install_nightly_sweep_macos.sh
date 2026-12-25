#!/bin/sh
# Install the 11:59 PM nightly Trckr sweep as a launchd agent (macOS). Box clock must be Eastern.
# Usage: scheduler/install_nightly_sweep_macos.sh [--uninstall]
set -eu
LABEL=com.nougen.trckr-nightly-sweep
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SCRIPT="$(cd "$(dirname "$0")/.." && pwd)/workers/trckr/hooks/trckr_nightly_sweep.py"
if [ "${1:-}" = "--uninstall" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"; echo "removed $LABEL"; exit 0
fi
cat > "$PLIST" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>ProgramArguments</key><array><string>/usr/bin/python3</string><string>$SCRIPT</string><string>--hours</string><string>26</string></array>
<key>StartCalendarInterval</key><dict><key>Hour</key><integer>23</integer><key>Minute</key><integer>59</integer></dict>
<key>StandardOutPath</key><string>$HOME/.claude/trckr/nightly-sweep.log</string>
<key>StandardErrorPath</key><string>$HOME/.claude/trckr/nightly-sweep.log</string>
</dict></plist>
P
mkdir -p "$HOME/.claude/trckr"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL (23:59 daily, 26h overlapping window; reruns are idempotent)"
