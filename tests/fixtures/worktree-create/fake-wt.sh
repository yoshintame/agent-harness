#!/usr/bin/env bash
set -eu

dir=""
create=0
branch=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -C) dir="$2"; shift 2 ;;
    --create) create=1; shift ;;
    switch | --no-cd | --yes) shift ;;
    --format) shift 2 ;;
    *) branch="$1"; shift ;;
  esac
done

printf 'create=%s branch=%s\n' "$create" "$branch" >> "$FAKE_WT_CALLS"

target="$FAKE_WT_ROOT/$branch"
make_tree() {
  if [ "$create" -eq 1 ]; then
    git -C "$dir" worktree add -q -b "$1" "$target" >&2
  else
    git -C "$dir" worktree add -q "$target" "$1" >&2
  fi
}

case "$FAKE_WT_MODE" in
  single)
    make_tree "$branch"
    echo '{"path":"/decoy/from-stderr","branch":"decoy"}' >&2
    printf '{"action":"created","branch":"%s","path":"%s","created_branch":true}\n' "$branch" "$target"
    ;;
  multi)
    make_tree "$branch"
    printf '{\n  "action": "created",\n  "branch": "%s",\n  "path": "%s"\n}\n' "$branch" "$target"
    ;;
  invalid)
    make_tree "$branch"
    echo 'fake-wt diagnostic' >&2
    echo 'Created worktree, not JSON'
    ;;
  truncated)
    make_tree "$branch"
    printf '{\n  "branch": "%s",\n  "path": "%s"\n' "$branch" "$target"
    ;;
  no-path)
    make_tree "$branch"
    printf '{"action":"created","branch":"%s"}\n' "$branch"
    ;;
  missing-dir)
    printf '{"action":"created","branch":"%s","path":"%s"}\n' "$branch" "$FAKE_WT_ROOT/nowhere"
    ;;
  relative)
    make_tree "$branch"
    printf '{"action":"created","branch":"%s","path":"wts/%s"}\n' "$branch" "$branch"
    ;;
  wrong-branch)
    make_tree "$branch-other"
    printf '{"action":"created","branch":"%s-other","path":"%s"}\n' "$branch" "$target"
    ;;
  head-mismatch)
    make_tree "$branch-other"
    printf '{"action":"created","branch":"%s","path":"%s"}\n' "$branch" "$target"
    ;;
  fail-before)
    echo 'fake-wt: pre-switch failed' >&2
    exit 3
    ;;
  fail-after)
    make_tree "$branch"
    echo 'fake-wt: pre-start failed' >&2
    printf '{"action":"created","branch":"%s","path":"%s"}\n' "$branch" "$target"
    exit 4
    ;;
  *)
    echo "fake-wt: unknown mode $FAKE_WT_MODE" >&2
    exit 99
    ;;
esac
