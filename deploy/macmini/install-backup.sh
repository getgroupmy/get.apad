#!/usr/bin/env bash
# Installs (or with --remove, removes) a daily backup on the Mac mini: a launchd agent that runs
# `deploy/macmini/gateway backup` at 03:17 every day, logging to ~/Library/Logs/getapad-backup.log.
# launchd runs it only while you are logged in, and catches up after the Mac wakes from sleep.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
label=org.getapad.backup
plist="$HOME/Library/LaunchAgents/$label.plist"
log="$HOME/Library/Logs/getapad-backup.log"
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
if [ "${1:-}" = "--remove" ]; then rm -f "$plist"; echo "Daily backup removed."; exit 0; fi
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
 <key>Label</key><string>$label</string>
 <key>ProgramArguments</key><array><string>$here/gateway</string><string>backup</string></array>
 <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:$HOME/.orbstack/bin:/Applications/Docker.app/Contents/Resources/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
 <key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>17</integer></dict>
 <key>StandardOutPath</key><string>$log</string>
 <key>StandardErrorPath</key><string>$log</string>
</dict>
</plist>
PLIST
launchctl bootstrap "gui/$(id -u)" "$plist"
echo "Daily backup installed (03:17). Run one now with: launchctl kickstart gui/$(id -u)/$label"
echo "Log: $log"
