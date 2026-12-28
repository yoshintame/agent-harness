_sync_tz() {
  local tz
  tz=$(command git config --get user.timezone 2>/dev/null)
  if [ -n "$tz" ]; then export TZ="$tz"; else unset TZ; fi
}

cd() { builtin cd "$@" && _sync_tz; }

rm() { command gtrash put "$@"; }

_sync_tz
