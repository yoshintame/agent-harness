#!/bin/bash

(($# == 1)) || exec "$@"

s=$1
tail=' && pwd -P >| '
[[ "$s" == *"$tail"* ]] || exec /bin/sh -c "$s"

a=zsh b=bash
[[ "${SHELL-}" == *bash* ]] && a=bash b=zsh
pick() {
  local c
  for c in "$@"; do
    [[ "$c" == /*bash* || "$c" == /*zsh* ]] && [[ -x "$c" ]] && shell=$c && return 0
  done
  return 1
}
shell=/bin/bash
pick "${CLAUDE_CODE_SHELL-}" "${SHELL-}" ||
  pick "$(type -P $a)" {/bin,/usr/bin,/usr/local/bin,/opt/homebrew/bin}/$a {/bin,/usr/bin,/usr/local/bin,/opt/homebrew/bin}/$b ||
  pick "$(type -P $b)"

cwd_file=${s##*"$tail"}
pre=${s%"$tail"*}
[[ "$cwd_file" =~ ^/[^[:space:]\'\"\\]*cwd[^[:space:]/\'\"\\]*$ ]] || exec "$shell" -c "$s"

redir=''
if [[ "$pre" == *' < /dev/null' ]]; then
  redir=' < /dev/null'
  pre=${pre%' < /dev/null'}
fi

sq="'\"'\"'"
head=''
word=''
rest=$pre
while [[ "$rest" == *' && eval '* ]]; do
  head+=${rest%%' && eval '*}
  rest=${rest#*' && eval '}
  cand=$rest
  if [[ "$cand" =~ ^[A-Za-z0-9_@%+=:,./-]+$ ]]; then
    word=$cand
    break
  fi
  if [[ "$cand" == \'*\' && ${#cand} -ge 2 ]]; then
    inner=${cand:1:${#cand}-2}
    stripped=${inner//"$sq"/}
    if [[ "$stripped" != *\'* ]]; then
      word=${inner//"$sq"/\'}
      break
    fi
  fi
  head+=' && eval '
done
[[ -n "$word" ]] || exec "$shell" -c "$s"

# shellcheck source=lib/heavy-prefilter.bash
. "${BASH_SOURCE[0]%/*}/lib/heavy-prefilter.bash" 2>/dev/null || exec "$shell" -c "$s"
heavy_prefilter "$word" || exec "$shell" -c "$s"

heavy=$(command -v heavy 2>/dev/null)
[[ "$heavy" == /* && -x "$heavy" ]] || exec "$shell" -c "$s"
dir=${HEAVY_DIR:-/tmp/claude-$UID/heavy}

lib="${BASH_SOURCE[0]%/*}/lib/heavy.bash"
new=$(
  export LC_ALL=C
  # shellcheck source=lib/heavy.bash
  . "$lib" 2>/dev/null || exit 1
  heavy_rewrite "$word" "$heavy" "$dir" || exit 1
  heavy_dir_ready "$dir" || exit 1
  printf '%s.' "$HEAVY_NEW"
) 2>/dev/null || exec "$shell" -c "$s"
new=${new%.}
[[ -n "$new" && "$new" != "$word" ]] || exec "$shell" -c "$s"

exec "$shell" -c "$head && eval '${new//\'/$sq}'$redir$tail$cwd_file"
