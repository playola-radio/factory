#!/usr/bin/env bash
# Unloads and removes the launchd agents: the jobs named as arguments, or all of them. Safe to run again:
# missing labels and files are ignored.
set -euo pipefail

AGENTS_DIR="$HOME/Library/LaunchAgents"
LABELS=(com.playola.factory-watch com.playola.factory-updater com.playola.factory-metrics com.playola.factory-score)

# Check every job named before touching any.
for job in "$@"; do
  if [[ "$job" == *" "* || " ${LABELS[*]} " != *" $job "* ]]; then
    echo "unknown job: $job" >&2
    exit 1
  fi
done
if [ $# -gt 0 ]; then LABELS=("$@"); fi

for label in "${LABELS[@]}"; do
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  rm -f "$AGENTS_DIR/$label.plist"
  echo "removed $label"
done
