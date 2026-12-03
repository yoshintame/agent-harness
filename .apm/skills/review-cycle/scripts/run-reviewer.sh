#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: run-reviewer.sh <worktree> <brief-file>" >&2
  exit 2
fi

worktree=$1
brief=$2

if [[ ! -s $brief ]]; then
  echo "файл задания не найден или пуст: $brief" >&2
  exit 2
fi
if ! git -C "$worktree" rev-parse --verify HEAD >/dev/null 2>&1; then
  echo "не git-репозиторий или нет HEAD: $worktree" >&2
  exit 2
fi

dir=$(mktemp -d)
status_before=$(git --no-optional-locks -C "$worktree" status --porcelain)
head_before=$(git -C "$worktree" rev-parse HEAD)

rc=0
codex exec -C "$worktree" -s read-only -m "${REVIEW_MODEL:-gpt-6.2-sol}" -c model_reasoning_effort="${REVIEW_EFFORT:-high}" --ephemeral -o "$dir/report.md" - < "$brief" > "$dir/log" 2>&1 || rc=$?

status_after=$(git --no-optional-locks -C "$worktree" status --porcelain)
head_after=$(git -C "$worktree" rev-parse HEAD)

if [[ $status_before != "$status_after" || $head_before != "$head_after" ]]; then
  {
    echo "дерево изменилось во время ревью: $worktree"
    echo "HEAD: $head_before -> $head_after"
    echo "git status --porcelain (до / после):"
    diff <(printf '%s\n' "$status_before") <(printf '%s\n' "$status_after") || true
    echo "лог: $dir/log"
  } >&2
  exit 3
fi

if [[ $rc -ne 0 ]]; then
  echo "codex завершился с кодом $rc, лог: $dir/log" >&2
  exit 1
fi
if [[ ! -s $dir/report.md ]]; then
  echo "отчёт пуст или отсутствует, лог: $dir/log" >&2
  exit 1
fi
first_line=$(head -n 1 "$dir/report.md")
if [[ $first_line != "СТАТУС: готово" ]]; then
  echo "первая строка отчёта не «СТАТУС: готово»: $first_line; отчёт: $dir/report.md, лог: $dir/log" >&2
  exit 1
fi

echo "$dir/report.md"
