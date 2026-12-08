#!/bin/bash
cd "$(dirname "$0")"
# Node installed with nvm is not on the PATH of a double-clicked script
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Get the LTS version from https://nodejs.org and run this again."
  read -r -p "Press Enter to close"
  exit 1
fi
# mirror the windows browser-window-script opened with --openbox
node openbox.mjs --attach "$@"
read -r -p "Press Enter to close"
