#!/usr/bin/env bash
# Grades the finished PRs not graded yet (`factory score`). launchd gives a bare environment, so this sources
# $FACTORY_HOME/env, which must put node and outside-voice on PATH. It needs no token, so it never reads secrets.env.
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
set +a

exec node "$REPO_DIR/bin/factory.ts" score
