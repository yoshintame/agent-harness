#!/usr/bin/env bash
set -eu

_self="$(readlink -f "$0" 2>/dev/null || realpath "$0" 2>/dev/null || printf '%s' "$0")"
_lib="$(dirname "$_self")/lib/cc-link.sh"
# shellcheck source=/dev/null
[ -f "$_lib" ] && . "$_lib"

fail() {
  local code="$1"
  shift
  printf 'WorktreeCreate hook: %s\n' "$@" >&2
  exit "$code"
}

input="$(cat)"

if [ "${WT_HOOK_LOG:-0}" = "1" ]; then
  log_dir="$HOME/.claude/logs"
  mkdir -p "$log_dir"
  {
    printf '=== %s ===\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '%s\n' "$input"
  } >> "$log_dir/worktree-create.jsonl"
fi

printf '%s' "$input" | jq -e 'type == "object"' >/dev/null 2>&1 \
  || fail 1 "stdin is not a JSON object (set WT_HOOK_LOG=1 to capture raw stdin to ~/.claude/logs/worktree-create.jsonl)"

worktree_name="$(printf '%s' "$input" | jq -r '.name // empty | strings')"
cwd="$(printf '%s' "$input" | jq -r '.cwd // empty | strings')"
session_id="$(printf '%s' "$input" | jq -r '.session_id // empty | strings')"

[ -n "$worktree_name" ] || fail 1 "missing 'name' in stdin (set WT_HOOK_LOG=1 to capture raw stdin to ~/.claude/logs/worktree-create.jsonl)"
[ -n "$cwd" ] || fail 1 "missing 'cwd' in stdin"
[ -d "$cwd" ] || fail 1 "cwd '$cwd' is not a directory"
git check-ref-format --branch "$worktree_name" >/dev/null 2>&1 || fail 1 "'$worktree_name' is not a valid branch name"

common_dir="$(git -C "$cwd" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" \
  || fail 1 "cwd '$cwd' is not inside a git repository"

state_dir="$common_dir/claude-worktree-create"
key="$(printf '%s' "$worktree_name" | git hash-object --stdin)"
lock_file="$state_dir/$key.lock"
intent="$state_dir/$key.pending"
pending_name="claude-worktree-pending"

mkdir -p "$state_dir" || fail 1 "cannot create '$state_dir'"
exec 9>>"$lock_file" || fail 1 "cannot open '$lock_file'"
perl -MFcntl=:flock -MTime::HiRes=time,sleep -e '
  open(my $fh, ">&=", 9) or exit 2;
  my $deadline = time + $ARGV[0];
  until (flock($fh, LOCK_EX | LOCK_NB)) {
    exit 1 if time >= $deadline;
    sleep 0.1;
  }
' "${WORKTREE_CREATE_LOCK_TIMEOUT:-50}" \
  || fail 1 "another WorktreeCreate call for '$worktree_name' is still running; retry when it finishes"

registered_path=""
find_registered() {
  local listing
  listing="$(git -C "$cwd" worktree list --porcelain)" || fail 1 "git worktree list failed in '$cwd'"
  registered_path="$(printf '%s\n' "$listing" \
    | awk -v ref="refs/heads/$worktree_name" '
        /^worktree / { wt = substr($0, 10) }
        $0 == "branch " ref { print wt; exit }
      ')"
}

pending_marker() {
  local git_dir
  git_dir="$(git -C "$1" rev-parse --path-format=absolute --git-dir 2>/dev/null)" || return 1
  printf '%s/%s' "$git_dir" "$pending_name"
}

refuse() {
  local code="$1" path="$2" reason="$3" marker
  if marker="$(pending_marker "$path")" && { [ -e "$marker" ] || printf '%s\n' "$reason" > "$marker"; }; then
    rm -f "$intent"
    fail "$code" "worktree '$path' for '$worktree_name' is not ready: $reason" \
      "it is kept as is; inspect it and finish its setup, then delete '$marker' to use it," \
      "or move its data out and remove the worktree yourself"
  fi
  fail "$code" "worktree '$path' for '$worktree_name' is not ready: $reason" \
    "it is kept as is, but this state cannot be recorded in its git dir; '$intent' stays until it is resolved"
}

fail_gone() {
  fail "$1" "worktree for '$worktree_name' is registered at '$registered_path', but the directory is gone" \
    "restore the directory or remove its stale registration before retrying"
}

readiness_problem() {
  local path="$1" head
  case "$path" in
    /*) ;;
    *) printf "path '%s' is not absolute" "$path"; return ;;
  esac
  [ -d "$path" ] || { printf "directory '%s' does not exist" "$path"; return; }
  head="$(git -C "$path" symbolic-ref -q HEAD 2>/dev/null)" || head=""
  [ "$head" = "refs/heads/$worktree_name" ] \
    || printf "'%s' is on '%s', expected refs/heads/%s" "$path" "${head:-detached HEAD}" "$worktree_name"
}

canonical() {
  (cd "$1" 2>/dev/null && pwd -P)
}

if [ -e "$intent" ]; then
  find_registered
  if [ -n "$registered_path" ] && [ -d "$registered_path" ]; then
    refuse 1 "$registered_path" "an earlier creation was interrupted"
  fi
fi

find_registered

if [ -n "$registered_path" ]; then
  [ -d "$registered_path" ] || fail_gone 1
  marker="$(pending_marker "$registered_path")" || fail 1 "cannot read the git dir of '$registered_path'"
  [ ! -e "$marker" ] || refuse 1 "$registered_path" "$(cat "$marker")"
  problem="$(readiness_problem "$registered_path")"
  [ -z "$problem" ] || refuse 1 "$registered_path" "$problem"
  worktree_path="$registered_path"
else
  if git -C "$cwd" show-ref --verify --quiet "refs/heads/$worktree_name"; then
    wt_args=(switch "$worktree_name")
  else
    wt_args=(switch --create "$worktree_name")
  fi

  : > "$intent" || fail 1 "cannot write '$intent'"

  wt_status=0
  wt_stdout="$(wt -C "$cwd" "${wt_args[@]}" --no-cd --yes --format json 9>&-)" || wt_status=$?

  find_registered

  reason=""
  wt_path=""
  wt_branch=""
  if printf '%s' "$wt_stdout" | jq -e 'type == "object"' >/dev/null 2>&1; then
    wt_path="$(printf '%s' "$wt_stdout" | jq -r '.path // empty | strings')"
    wt_branch="$(printf '%s' "$wt_stdout" | jq -r '.branch // empty | strings')"
  else
    reason="wt stdout is not a JSON object"
  fi

  if [ "$wt_status" -ne 0 ]; then
    reason="wt exited with status $wt_status"
  elif [ -n "$reason" ]; then
    :
  elif [ -z "$wt_path" ]; then
    reason="wt JSON has no 'path'"
  elif [ "$wt_branch" != "$worktree_name" ]; then
    reason="wt JSON reports branch '$wt_branch', expected '$worktree_name'"
  elif [ -z "$registered_path" ]; then
    reason="wt JSON path '$wt_path' is not a registered worktree of branch '$worktree_name'"
  else
    reason="$(readiness_problem "$wt_path")"
    if [ -z "$reason" ] && [ "$(canonical "$wt_path")" != "$(canonical "$registered_path")" ]; then
      reason="wt JSON path '$wt_path' differs from the registered worktree '$registered_path'"
    fi
  fi

  if [ -n "$reason" ]; then
    if [ -n "$wt_stdout" ]; then
      printf 'WorktreeCreate hook: wt stdout:\n%s\n' "$wt_stdout" >&2
    fi
    code="$wt_status"
    [ "$code" -ne 0 ] || code=1
    if [ -n "$registered_path" ]; then
      [ -d "$registered_path" ] || fail_gone "$code"
      refuse "$code" "$registered_path" "$reason"
    fi
    rm -f "$intent"
    fail "$code" "$reason; no worktree of branch '$worktree_name' exists"
  fi

  worktree_path="$wt_path"
  rm -f "$intent"
fi

git_config() {
  local attempt=1 attempts="${WORKTREE_CREATE_CONFIG_ATTEMPTS:-30}" err
  while :; do
    if err="$(git "$@" 2>&1 >/dev/null)"; then
      return 0
    fi
    case "$err" in
      *"could not lock config file"*)
        if [ "$attempt" -lt "$attempts" ]; then
          attempt=$((attempt + 1))
          sleep 0.1
          continue
        fi
        ;;
    esac
    printf '%s\n' "$err" >&2
    return 1
  done
}

if [ -n "$session_id" ]; then
  if [ "$(git -C "$worktree_path" config --local --get --bool extensions.worktreeConfig 2>/dev/null)" != "true" ]; then
    git_config -C "$worktree_path" config --local extensions.worktreeConfig true \
      || fail 1 "cannot enable extensions.worktreeConfig for '$worktree_path'"
  fi
  if [ "$(git -C "$worktree_path" config --worktree --get claude.sessionId 2>/dev/null)" != "$session_id" ]; then
    git_config -C "$worktree_path" config --worktree claude.sessionId "$session_id" \
      || fail 1 "cannot bind session '$session_id' to worktree '$worktree_path'"
  fi

  if command -v cc_link_session >/dev/null 2>&1; then
    cc_link_session "$session_id" "$cwd" "$worktree_path" 9>&- || true
  fi
fi

printf '%s\n' "$worktree_path"
