#!/usr/bin/env bash
set -eu

input="$(cat)"
IFS=$'\t' read -r source cwd transcript < <(jq -r '
  select(.hook_event_name == "SessionStart" and (.source | IN("startup", "resume", "clear", "compact", "fork")))
  | [.source, .cwd // "", .transcript_path // ""] | @tsv' 2>/dev/null <<<"$input") || exit 0

marker='<!-- agent-harness:session-start -->'
case "$source" in
  resume | fork | compact)
    last="$(grep -aF -e "\"$marker\\n" -e '"type":"compacted"' -- "$transcript" 2>/dev/null | tail -n 1)"
    [[ "$last" != *"\"$marker\\n"* ]] || exit 0
    ;;
esac

prompts="${BASH_SOURCE[0]%/*}/../../shared/prompts"
files=()
[ -n "${AGENT_HARNESS_CHILD:-}" ] || files+=("$prompts/main-session.md")
[ -z "${PASEO_AGENT_ID:-}" ] || files+=("$prompts/paseo.md")

root="$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null || (cd "$cwd" && pwd -P) || echo /)"
home="$(cd "$HOME" && pwd -P)"
above=()
while root="$(dirname "$root")" && [ "$root" != "$home" ] && [ "$root" != / ]; do
  above=("$root"/{CLAUDE.md,.claude/CLAUDE.md,CLAUDE.local.md,AGENTS.md,.claude/AGENTS.md} ${above[@]+"${above[@]}"})
done
for file in ${above[@]+"${above[@]}"}; do
  [ -f "$file" ] || continue
  for seen in ${files[@]+"${files[@]}"}; do cmp -s "$file" "$seen" && continue 2; done
  files+=("$file")
done
[ "${#files[@]}" -gt 0 ] || exit 0

text="$(printf '%s\n' "$marker"; awk 'FNR == 1 { print "" } 1' "${files[@]}")"
bytes="$(LC_ALL=C; echo "${#text}")"
[ "$bytes" -lt 9500 ] || echo "main-session.sh: $bytes bytes of instructions, Codex cuts hook text at about 10000" >&2
jq -n --arg text "$text" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $text}}'
