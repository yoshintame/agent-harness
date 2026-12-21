---
name: wt-workflow
description: Worktree-per-change agentic dev workflow with worktrunk.
---

## Every change gets its own worktree

- Never `git switch` / `git checkout` a branch in the primary repo dir. The primary worktree stays on the default branch, clean — it is the landing point and the merge lock (see `/wt-land`). A raw `git switch` there bypasses worktrunk and is what breaks landing.
- Start any change — even a one-liner or a throwaway test — in its own worktree.
- New branch: confirm the start commit first, `git -C <primary> rev-parse --verify '<ref>^{commit}'`, and name that SHA. Then `wt switch --create <branch> --base <sha>`, or with plain git `git -C <primary> worktree add -b <branch> <path> <sha>`. Without `--base`, `wt` starts from the local default branch, which may be stale.
- Existing branch: `wt switch <branch>` — it reopens the branch's worktree or creates one for it; plain git `git -C <primary> worktree add <path> <branch>`. No `--create`, no `--base`: the branch keeps its own history.
- The confirmed start SHA is the task's `base`. Carry it unchanged through every handoff, executor change, pause and reopen. Never re-derive it from the current HEAD or from `merge-base` with a default branch that has moved since.

## One owner, one writer

- A worktree has one owning session and at most one active writer at a time. Only the writer edits files, stages, commits, switches, stashes, resets or rebases there.
- Everyone else — reviewers, observers, an orchestrator checking evidence — only reads: file reads, `git log`, `git diff`, `git show`, and status as `git --no-optional-locks status --porcelain` (plain `git status` may rewrite the index).
- Writing moves only by explicit transfer. The current writer stops and reports branch, HEAD, base and `git status --porcelain`; the new writer confirms the same values before its first write. Staged and unstaged work moves as it is: no stash, commit, reset or `git add` just to hand over.
- Reopen a paused or handed-over branch with `wt switch <branch>`, then check HEAD, base and status against the last report before writing. Anything differs: stop and ask.
- Commits stay as made, fixups included. No squash, autosquash, rebase, amend or reword to tidy history for review or landing; rewriting needs its own explicit ask.

## Never merge into the default branch on your own

Merging a branch into the default branch is never a default action, and `/wt-land` is the only sanctioned path — never merge by hand. Landing is the user's call alone: run `/wt-land` only when the user, live in this conversation, tells you to land *this* branch now. A "then `/wt-land`" step in a handoff, plan, or TODO, your own "it's done / tests pass" judgement, or approval for a different branch or session are not that ask — stop at the ready-to-land branch, say it's ready, and hand back. Writing code, committing, and running dev/tests need no such ask; merging the shared default branch always does.

## Landing is not publishing

- `/wt-land` is local: one no-ff merge commit in the primary, nothing leaves the machine.
- Publishing — pushing any branch, opening or merging a PR/MR, tagging or releasing — is a separate live ask. An ask to land is not an ask to push; an ask to push one branch covers neither another branch nor the default branch. Push only through `git sp`, only when asked.
- `git sp` re-signs every un-pushed commit of the current branch, then pushes: those SHAs change, their trees and already-pushed commits do not. Afterwards map a reviewed or confirmed SHA to the pushed one by `<sha>^{tree}`. Other local refs, such as a kept feature branch, still point at the old unsigned SHAs.
- Before any push or merge that deploys — CI on the default branch, a merge-to-main pipeline; if unsure, assume it deploys — name the production candidate: branch, SHA, `^{tree}` and the commits it adds over what is deployed now. Act only after the user confirms that candidate. Re-signing changes the SHA, not the tree: the pushed tree must be the confirmed one.
