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

marker_dir="$common_dir/claude-worktree-create"
marker="$marker_dir/$(printf '%s' "$worktree_name" | git hash-object --stdin)"

find_worktree() {
  git -C "$cwd" worktree list --porcelain \
    | awk -v ref="refs/heads/$worktree_name" '
        /^worktree / { wt = substr($0, 10) }
        $0 == "branch " ref { print wt; exit }
      '
}

check_ready() {
  local path="$1"
  case "$path" in
    /*) ;;
    *) fail 1 "worktree path '$path' is not absolute" ;;
  esac
  [ -d "$path" ] || fail 1 "worktree directory '$path' does not exist"
  local head
  head="$(git -C "$path" symbolic-ref -q HEAD 2>/dev/null)" || head=""
  [ "$head" = "refs/heads/$worktree_name" ] \
    || fail 1 "worktree '$path' is on '${head:-detached HEAD}', expected refs/heads/$worktree_name"
}

worktree_list="$(find_worktree)" || fail 1 "git worktree list failed in '$cwd'"

if [ -n "$worktree_list" ]; then
  worktree_path="$worktree_list"
  [ -d "$worktree_path" ] \
    || fail 1 "worktree for branch '$worktree_name' is registered at '$worktree_path', but the directory is gone" \
      "inspect it and run 'git -C \"$cwd\" worktree prune' before retrying"
  if [ -e "$marker" ]; then
    fail 1 "worktree '$worktree_path' was left partial by an earlier failed or interrupted creation; it is kept as is" \
      "finish setup with 'wt -C \"$worktree_path\" hook pre-start' and then remove '$marker'," \
      "or remove the worktree with 'wt -C \"$cwd\" remove \"$worktree_name\"' and retry"
  fi
  check_ready "$worktree_path"
else
  if git -C "$cwd" show-ref --verify --quiet "refs/heads/$worktree_name"; then
    wt_args=(switch "$worktree_name")
  else
    wt_args=(switch --create "$worktree_name")
  fi

  mkdir -p "$marker_dir" || fail 1 "cannot create '$marker_dir'"
  : > "$marker" || fail 1 "cannot write '$marker'"

  wt_out="$(mktemp "${TMPDIR:-/tmp}/worktree-create.XXXXXX")"
  trap 'rm -f "$wt_out"' EXIT
  set +e
  wt -C "$cwd" "${wt_args[@]}" --no-cd --yes --format json >"$wt_out"
  wt_status=$?
  set -e

  wt_path=""
  wt_branch=""
  json_ok=0
  if jq -e 'type == "object"' "$wt_out" >/dev/null 2>&1; then
    json_ok=1
    wt_path="$(jq -r '.path // empty | strings' "$wt_out")"
    wt_branch="$(jq -r '.branch // empty | strings' "$wt_out")"
  fi

  if [ "$wt_status" -ne 0 ]; then
    if [ -n "$wt_path" ]; then
      fail "$wt_status" "wt exited with status $wt_status after creating '$wt_path'; the partial worktree is kept as is" \
        "finish setup with 'wt -C \"$wt_path\" hook pre-start' and then remove '$marker'," \
        "or remove the worktree with 'wt -C \"$cwd\" remove \"$worktree_name\"' and retry"
    fi
    fail "$wt_status" "wt exited with status $wt_status without creating a worktree"
  fi

  if [ "$json_ok" -ne 1 ]; then
    printf 'WorktreeCreate hook: wt stdout is not a JSON object:\n' >&2
    cat "$wt_out" >&2
    fail 1 "readiness of the worktree for '$worktree_name' is unknown; inspect it and remove '$marker' before retrying"
  fi
  [ -n "$wt_path" ] || fail 1 "wt JSON has no 'path': $(jq -c . "$wt_out")"
  [ "$wt_branch" = "$worktree_name" ] || fail 1 "wt JSON reports branch '$wt_branch', expected '$worktree_name'"
  check_ready "$wt_path"
  worktree_path="$wt_path"
  rm -f "$marker"
fi

if [ -n "$session_id" ]; then
  if ! git -C "$worktree_path" config extensions.worktreeConfig true >/dev/null 2>&1 \
    || ! git -C "$worktree_path" config --worktree claude.sessionId "$session_id" >/dev/null 2>&1; then
    fail 1 "cannot bind session '$session_id' to worktree '$worktree_path'"
  fi

  if command -v cc_link_session >/dev/null 2>&1; then
    cc_link_session "$session_id" "$cwd" "$worktree_path" || true
  fi
fi

printf '%s\n' "$worktree_path"
