#!/bin/sh
# Open Relay from source in a separate VS Code instance (its own user data and
# extensions under ~/.relay/vscode-dev). It is a different process from your
# normal VS Code, so it can never reload or close your other windows.
#
# Its Relay folder is ~/.relay-dev, not ~/.relay: trying a change here never touches the
# agents, workflows, knowledge or servers your installed Relay uses. The first time, it
# starts as a copy of ~/.relay (scripts/dev-window.sh --reset copies it again).
#
# Usage: scripts/dev-window.sh [--reset] [folder]   (default: ~/Development/relay-sandbox)
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CODE="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
REAL="$HOME/.relay"
DEV="$HOME/.relay-dev"

if [ "$1" = "--reset" ]; then
  shift
  rm -rf "$DEV"
fi
if [ ! -d "$DEV" ]; then
  mkdir -p "$DEV"
  for item in agents workflows knowledge skills rules.md remotes.json; do
    if [ -e "$REAL/$item" ]; then cp -R "$REAL/$item" "$DEV/"; fi
  done
  echo "Dev Relay folder: $DEV (a copy of $REAL)"
fi

export RELAY_HOME="$DEV"
exec "$CODE" \
  --user-data-dir "$REAL/vscode-dev/user" \
  --extensions-dir "$REAL/vscode-dev/extensions" \
  --extensionDevelopmentPath="$ROOT" \
  --enable-proposed-api=shepless.relay \
  "${1:-$HOME/Development/relay-sandbox}"
