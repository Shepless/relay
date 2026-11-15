#!/bin/sh
# Open Relay from source in a separate VS Code instance (its own user data and
# extensions under ~/.relay/vscode-dev). It is a different process from your
# normal VS Code, so it can never reload or close your other windows.
# Usage: scripts/dev-window.sh [folder]   (default: ~/Development/relay-sandbox)
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CODE="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
exec "$CODE" \
  --user-data-dir "$HOME/.relay/vscode-dev/user" \
  --extensions-dir "$HOME/.relay/vscode-dev/extensions" \
  --extensionDevelopmentPath="$ROOT" \
  --enable-proposed-api=shepless.relay \
  "${1:-$HOME/Development/relay-sandbox}"
