#!/usr/bin/env bash
set -eu

input="$(cat)"
IFS=$'\t' read -r source cwd transcript < <(jq -r '
  select(.hook_event_name == "SessionStart" and (.source | IN("startup", "resume", "clear", "compact", "fork")))
  | [.source, .cwd // "", .transcript_path // ""] | @tsv' 2>/dev/null <<<"$input") || exit 0

marker='<!-- agent-harness:session-start -->'
prompts="${BASH_SOURCE[0]%/*}/../../shared/prompts"
paseo="$prompts/paseo.md"

deliver() {
  local text
  text="$(printf '%s\n' "$marker"; awk 'FNR == 1 { print "" } 1' "$@")"
  jq -n --arg text "$text" '{hookSpecificOutput: {hookEventName: "SessionStart", additionalContext: $text}}'
}

case "$source" in
  resume | fork | compact)
    last="$(grep -aF -e "\"$marker\\n" -e '"type":"compacted"' -- "$transcript" 2>/dev/null | tail -n 1)"
    if [[ "$last" == *"\"$marker\\n"* ]]; then
      if [ -n "${PASEO_AGENT_ID:-}" ] && [ -r "$paseo" ] && [[ "$last" != *"$(sed 's/\..*//;q' "$paseo")"* ]]; then
        deliver "$paseo"
      fi
      exit 0
    fi
    ;;
esac

own=()
[ -n "${AGENT_HARNESS_CHILD:-}" ] || own+=("$prompts/main-session.md")
[ -z "${PASEO_AGENT_ID:-}" ] || own+=("$paseo")

root="$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null || (cd "$cwd" && pwd -P) || echo /)"
home="$(cd "$HOME" && pwd -P)"
above=()
while root="$(dirname "$root")" && [ "$root" != "$home" ] && [ "$root" != / ]; do
  above=("$root"/{CLAUDE.md,.claude/CLAUDE.md,CLAUDE.local.md,AGENTS.md,.claude/AGENTS.md} ${above[@]+"${above[@]}"})
done
files=()
for file in ${own[@]+"${own[@]}"} ${above[@]+"${above[@]}"}; do
  [ -f "$file" ] && [ -r "$file" ] || continue
  for seen in ${files[@]+"${files[@]}"}; do cmp -s "$file" "$seen" && continue 2; done
  files+=("$file")
done
[ "${#files[@]}" -eq 0 ] || deliver "${files[@]}"
