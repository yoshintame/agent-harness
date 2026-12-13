#!/bin/sh
for p in @scripts@; do
  [ -x "$p" ] && exec "$p" "$@"
done
[ "$#" -eq 1 ] || exec "$@"
case $1 in
  *' && pwd -P >| '*) ;;
  *) exec /bin/sh -c "$1" ;;
esac
a=zsh b=bash
case ${SHELL-} in *bash*) a=bash b=zsh ;; esac
for c in "${CLAUDE_CODE_SHELL-}" "${SHELL-}" "$(command -v $a)" /bin/$a /usr/bin/$a /usr/local/bin/$a /opt/homebrew/bin/$a /bin/$b /usr/bin/$b /usr/local/bin/$b /opt/homebrew/bin/$b "$(command -v $b)"; do
  case $c in
    /*bash* | /*zsh*) [ -x "$c" ] && exec "$c" -c "$1" ;;
  esac
done
exec /bin/bash -c "$1"
