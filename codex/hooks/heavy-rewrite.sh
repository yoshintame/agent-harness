#!/usr/bin/env bash
set -u
export LC_ALL=C

[[ -z "${HEAVY_HELD:-}" ]] || exit 0
input="$(cat)" || exit 0
cmd="$(jq -j 'select(.hook_event_name == "PreToolUse" and .tool_name == "Bash" and .tool_target_is_remote != true) | .tool_input.command | strings' <<<"$input" 2>/dev/null && printf x)" || exit 0
cmd="${cmd%x}"
[[ -n "$cmd" ]] || exit 0
lib="${BASH_SOURCE[0]%/*}/../../claude/hooks/lib"
# shellcheck source=SCRIPTDIR/../../claude/hooks/lib/heavy-prefilter.bash
. "$lib/heavy-prefilter.bash" 2>/dev/null || exit 0
heavy_prefilter "$cmd" || exit 0

heavy=$(command -v heavy 2>/dev/null)
[[ "$heavy" == /* && -x "$heavy" ]] || exit 0
codex_home="${CODEX_HOME:-$HOME/.codex}"
dir=$(awk '
/^[ \t]*\[/ { s = $0; sub(/#.*/, "", s); gsub(/[ \t]/, "", s); sec = s; next }
{
  if (sec == "[shell_environment_policy.set]") p = "^[ \t]*HEAVY_DIR[ \t]*=[ \t]*"
  else if (sec == "[shell_environment_policy]") p = "^[ \t]*(set[ \t]*\\.[ \t]*HEAVY_DIR|set[ \t]*=[ \t]*\\{(.*[,{ \t])?HEAVY_DIR)[ \t]*=[ \t]*"
  else if (sec == "") p = "^[ \t]*shell_environment_policy[ \t]*\\.[ \t]*set[ \t]*\\.[ \t]*HEAVY_DIR[ \t]*=[ \t]*"
  else next
  if (match($0, p "\"[^\"\\\\]*\"") || match($0, p "\047[^\047]*\047")) {
    v = substr($0, RSTART, RLENGTH)
    sub(p, "", v)
    out = substr(v, 2, length(v) - 2)
    n++
  }
}
END { if (n != 1) exit 1; print out }
' "$codex_home/config.toml" 2>/dev/null) || exit 0
[[ "$dir" == /?*/?* ]] || exit 0
cwd="$(jq -j '.cwd | strings' <<<"$input" 2>/dev/null && printf x)" || exit 0
cwd="${cwd%x}"

policy_allows() {
  local codex perl f d shell flag out line seen=$'\n' i
  local -a dirs files=() argv=()
  grep -Eqs '^[[:space:]]*(\[[[:space:]]*rules[[:space:]]*[].]|rules[[:space:]]*[.=])' /etc/codex/requirements.toml && return 1
  dirs=(/etc/codex "$codex_home")
  d="$cwd"
  [[ "$d" == /* ]] || d=/
  while :; do
    dirs+=("${d%/}/.codex")
    [[ "$d" != / ]] || break
    d="${d%/*}"
    [[ -n "$d" ]] || d=/
  done
  for d in "${dirs[@]}"; do
    for f in "$d"/rules/*.rules; do
      [[ -f "$f" ]] && files+=(-r "$f")
    done
  done
  ((${#files[@]} > 0)) || return 0
  codex=$(command -v codex 2>/dev/null) && [[ "$codex" == /* ]] || return 1
  perl=$(command -v perl 2>/dev/null) && [[ "$perl" == /* ]] || return 1
  check() {
    # shellcheck disable=SC2016
    out=$("$perl" -e 'my $t = shift; my $pid = fork // exit 125; if (!$pid) { setpgrp(0, 0); exec @ARGV or exit 127 } $SIG{ALRM} = sub { kill "KILL", -$pid; exit 124 }; alarm $t; waitpid($pid, 0); exit($? & 127 ? 128 : $? >> 8)' 5 "$codex" execpolicy check --resolve-host-executables "${files[@]}" -- "$@" 2>/dev/null) || return 1
    jq -es 'length == 1 and (.[0] | type == "object" and (.matchedRules | type == "array") and (if has("decision") then .decision == "allow" and (.matchedRules | length > 0 and all(.[]; type == "object" and keys == ["prefixRuleMatch"] and (.prefixRuleMatch | type == "object" and .decision == "allow" and (.matchedPrefix | type == "array" and length > 0 and all(.[]; type == "string"))))) else (.matchedRules | length == 0) end))' <<<"$out" >/dev/null 2>&1
  }
  while IFS= read -r shell; do
    [[ "$shell" == /* && -x "$shell" && "$seen" != *$'\n'"$shell"$'\n'* ]] || continue
    seen+="$shell"$'\n'
    for flag in -lc -c; do
      check "$shell" "$flag" "$cmd" || return 1
    done
  done <<EOF
$( (id -P 2>/dev/null | cut -d: -f10; getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7) | grep -E '/(zsh|bash|sh)$')
$(command -v zsh 2>/dev/null)
/bin/zsh
$(command -v bash 2>/dev/null)
/bin/bash
EOF
  while IFS= read -r line; do
    heavy_tokenize "${line%%:*}" "${line#*:}"
    ((${#x[@]} > 0)) || continue
    argv=()
    for ((i = 0; i < ${#x[@]}; i++)); do
      heavy_unquote "${x[i]}"
      argv+=("$REPLY")
    done
    check "${argv[@]}" || return 1
  done <<<"$HEAVY_SEGMENTS"
  return 0
}

heavy_unquote() {
  local s=$1 q="" c i
  REPLY=""
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    if [[ "$q" == "'" ]]; then
      if [[ "$c" == "'" ]]; then q=""; else REPLY+="$c"; fi
    elif [[ "$q" == '"' ]]; then
      if [[ "$c" == '"' ]]; then
        q=""
      elif [[ "$c" == \\ && "${s:i+1:1}" == [\$\`\"\\]* ]]; then
        i=$((i + 1))
        REPLY+="${s:i:1}"
      else
        REPLY+="$c"
      fi
    elif [[ "$c" == "'" || "$c" == '"' ]]; then
      q="$c"
    elif [[ "$c" == \\ ]]; then
      i=$((i + 1))
      REPLY+="${s:i:1}"
    else
      REPLY+="$c"
    fi
  done
}

new=$(
  exec 2>/dev/null
  # shellcheck source=SCRIPTDIR/../../claude/hooks/lib/heavy.bash
  . "$lib/heavy.bash" 2>/dev/null || exit 1
  HEAVY_NO_SUDO=1 heavy_rewrite "$cmd" "$heavy" "$dir" || exit 1
  policy_allows || exit 1
  p="${dir%/*}"
  [[ -e "$p" || -L "$p" ]] || mkdir -m 700 "$p" || [[ -e "$p" || -L "$p" ]] || exit 1
  heavy_dir_ready "$dir" || exit 1
  printf '%s.' "$HEAVY_NEW"
) 2>/dev/null || exit 0
new=${new%.}
[[ -n "$new" && "$new" != "$cmd" ]] || exit 0

jq -cn --arg c "$new" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: {command: $c}}}' 2>/dev/null || exit 0
