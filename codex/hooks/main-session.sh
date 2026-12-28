#!/usr/bin/env bash
set -eu

input="$(cat)"

if ! jq -e '
  .hook_event_name == "SessionStart"
  and (.source | IN("startup", "resume", "clear", "compact", "fork"))
' >/dev/null 2>&1 <<<"$input"; then
  exit 0
fi

prompts="${BASH_SOURCE[0]%/*}/../../shared/prompts"
files=()
[ -n "${AGENT_HARNESS_CHILD:-}" ] || files+=("$prompts/main-session.md")
[ -z "${PASEO_AGENT_ID:-}" ] || files+=("$prompts/paseo.md")
[ "${#files[@]}" -gt 0 ] || exit 0

jq -Rcs '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: .}}' "${files[@]}"
