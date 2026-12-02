#!/usr/bin/env bash
set -eu

[ -n "${CLAUDE_ENV_FILE:-}" ] || exit 0

_self="$(readlink -f "$0" 2>/dev/null || realpath "$0" 2>/dev/null || printf '%s' "$0")"
printf '. %q\n' "$(dirname "$_self")/lib/agent-env.bash" > "$CLAUDE_ENV_FILE"
