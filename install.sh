#!/usr/bin/env sh
# Install orchestra into the local Claude Code config. Extra args pass through to bin/install.mjs.
# Does not cd: relative --claude-dir / --data-dir resolve against the caller's cwd.
set -e
if ! command -v node >/dev/null 2>&1; then
  echo "node not found. Install Node 20 or newer: https://nodejs.org" >&2
  exit 1
fi
exec node "$(dirname "$0")/bin/install.mjs" install "$@"
