#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

input="$(cat)"
cmd="$(jq -j '.tool_input.command // ""' <<<"$input"; printf x)"
cmd="${cmd%x}"
[[ -n "$cmd" ]] || exit 0

dir="${HEAVY_DIR:-/tmp/claude-$UID/heavy}"
cont=$'\\\n'
flat="${cmd//"$cont"/}"
[[ "$flat" == *heavy* || "$flat" == *HEAVY* || "$flat" == *"${dir%/*}"* ]] || exit 0
[[ "$flat" =~ (rm|rmdir|mv|truncate|unlink|shred|find) ]] || exit 0

self="$(readlink -f "$0" 2>/dev/null || realpath "$0" 2>/dev/null || printf '%s' "$0")"
# shellcheck source=lib/heavy.bash
. "$(dirname "$self")/lib/heavy.bash"

heavy_tampers "$cmd" "$dir" || exit 0
jq -nc --arg r "$dir holds the heavy slot locks shared by every agent session; deleting or moving it or its files breaks the queue for all of them. Leave it alone: a dead holder frees its slot by itself, and \`heavy --pool <name> --status\` shows who holds one." \
  '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $r}}'
