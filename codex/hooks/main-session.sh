#!/usr/bin/env bash
set -eu

input="$(cat)"
[ -z "${AGENT_HARNESS_CHILD:-}" ] || exit 0

if ! jq -e '
  .hook_event_name == "SessionStart"
  and (.source | IN("startup", "resume", "clear", "compact", "fork"))
' >/dev/null 2>&1 <<<"$input"; then
  exit 0
fi

jq -cn --rawfile role "${BASH_SOURCE[0]%/*}/../../shared/prompts/main-session.md" '
  {hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $role}}
'
