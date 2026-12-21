#!/usr/bin/env bash
set -eu

[ -z "${AGENT_HARNESS_CHILD:-}" ] || { cat >/dev/null; exit 0; }

input="$(cat)"

session_id="$(printf '%s' "$input" | jq -r '.session_id // empty')"
provider="$(printf '%s' "$input" | jq -r 'if has("turn_id") then "codex" else "claude" end')"

last_title=""
if [ "$provider" = "codex" ]; then
  index="${CODEX_HOME:-$HOME/.codex}/session_index.jsonl"
  if [ -n "$session_id" ] && [ -f "$index" ]; then
    last_title="$(jq -Rr --arg id "$session_id" 'fromjson? | select(.id == $id) | .thread_name // empty' "$index" 2>/dev/null | tail -n 1 || true)"
  fi
else
  transcript="$(printf '%s' "$input" | jq -r '.transcript_path // empty')"
  if [ -z "$transcript" ] || [ ! -f "$transcript" ]; then
    cwd="$(printf '%s' "$input" | jq -r '.cwd // empty')"
    if [ -n "$cwd" ] && [ -n "$session_id" ]; then
      transcript="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(printf '%s' "$cwd" | sed 's#[/.]#-#g')/$session_id.jsonl"
    fi
  fi
  if [ -n "$transcript" ] && [ -f "$transcript" ]; then
    last_title="$(jq -Rr 'fromjson? | select(.type == "custom-title") | .customTitle // empty' "$transcript" 2>/dev/null | tail -n 1 || true)"
  fi
fi

self="$(readlink -f "$0" 2>/dev/null || realpath "$0" 2>/dev/null || printf '%s' "$0")"
harness="$(cd "$(dirname "$self")/../.." 2>/dev/null && pwd || true)"
scripts="$harness/.apm/skills/rename-session/scripts"
[ -f "$scripts/session-namer.ts" ] || scripts="$HOME/.agents/skills/rename-session/scripts"

bun="$(command -v bun 2>/dev/null || true)"
for candidate in "$HOME/.local/share/mise/shims/bun" "$HOME/.bun/bin/bun"; do
  if [ -z "$bun" ] && [ -x "$candidate" ]; then bun="$candidate"; fi
done
[ -n "$bun" ] || exit 0

if [ -z "$last_title" ]; then
  [ -n "$session_id" ] && [ -f "$scripts/session-namer.ts" ] || exit 0
  printf '%s' "$input" | "$bun" "$scripts/session-namer.ts" prepare --spawn >/dev/null 2>&1 || true
  exit 0
fi

case "$last_title" in
  "🟡 "* | "🟢 "*) ;;
  *) exit 0 ;;
esac

rename_script="$scripts/append-custom-title.ts"
[ -f "$rename_script" ] || exit 0

if [ "$provider" = "codex" ]; then
  env -u CLAUDE_CODE_SESSION_ID CODEX_THREAD_ID="$session_id" "$bun" "$rename_script" --status active >/dev/null 2>&1 || true
else
  env -u CODEX_THREAD_ID CLAUDE_CODE_SESSION_ID="$session_id" "$bun" "$rename_script" --status active >/dev/null 2>&1 || true
fi

exit 0
