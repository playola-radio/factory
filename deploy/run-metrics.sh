#!/usr/bin/env bash
# Posts last week's run report (`factory metrics --publish`). launchd gives a bare environment, so this sources the same
# per-machine files as run-watch.sh: $FACTORY_HOME/env (which must put node and gh on PATH), then secrets.env.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
FACTORY_HOME="${FACTORY_HOME:-$HOME/.factory}"

# `set -a` exports plain NAME=value lines to the command.
set -a
if [ -f "$FACTORY_HOME/env" ]; then
  # shellcheck disable=SC1091
  source "$FACTORY_HOME/env"
fi
if [ -f "$FACTORY_HOME/secrets.env" ]; then
  # shellcheck disable=SC1091
  source "$FACTORY_HOME/secrets.env"
fi
set +a

exec node "$REPO_DIR/bin/factory.ts" metrics --publish
