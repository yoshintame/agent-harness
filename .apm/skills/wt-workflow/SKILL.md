---
name: wt-workflow
description: Worktree-per-change agentic dev workflow with worktrunk.
---

## Every change gets its own worktree

- Never `git switch` / `git checkout` a branch in the primary repo dir. The primary worktree stays on the default branch, clean — it is the landing point and the merge lock (see `/wt-land`). A raw `git switch` there bypasses worktrunk and is what breaks landing.
- Start any change — even a one-liner or a throwaway test — in its own worktree.
- Hooks are shared by every worktree: `git worktree add` fires `post-checkout`, every commit `post-commit` and `reference-transaction`. Before creating a worktree or committing in a repo, check them with `git -C <primary> rev-parse --path-format=absolute --git-path hooks/<name>`. A hook that deploys or restarts something without filtering by branch or worktree: stop and ask first.
- New branch from the remote's default branch: check the target is fresh first. `git -C <primary> remote` empty means no remote — the local default branch is the target, nothing to fetch. With a remote, `git -C <primary> fetch <remote>` and take `<remote>/<default>`, even when the local default branch has no upstream (`'<default>@{u}'` fails): no upstream is not no remote. A fetch that fails is a blocker to report, not a reason to fall back to the local branch. If `git -C <primary> log --oneline <remote>/<default>..<default>` is not empty — landed, not yet published — show it and ask which to start from. Starting from those commits means a later `git sp` of the new branch re-signs and publishes them too, while the default branch keeps the unsigned copies: say so, and offer `<remote>/<default>` or publishing the default branch first as its own ask.
- Confirm the start commit, `git -C <primary> rev-parse --verify '<ref>^{commit}'`, and name that SHA. Then `wt switch --create <branch> --base <sha>`, or with plain git `git -C <primary> worktree add -b <branch> <path> <sha>`. Without `--base`, `wt` starts from the local default branch, which may be stale.
- Existing branch: `wt switch <branch>` — it reopens the branch's worktree or creates one for it; plain git `git -C <primary> worktree add <path> <branch>`. No `--create`, no `--base`: the branch keeps its own history. Published branch: fetch, and if `git -C <primary> log --oneline <branch>..<remote>/<branch>` is not empty, stop and ask before writing.
- The confirmed start SHA is the task's `base`. Carry it unchanged through every handoff, executor change, pause and reopen. Never re-derive it from the current HEAD or from `merge-base` with a default branch that has moved since.

## One owner, one writer

- The primary belongs to no task: only `/wt-land` writes there, one land at a time.
- A worktree has one owner: the session or Paseo workspace that created it or explicitly took it over, as the last handover report records. Another workspace on the same path, such as a background reviewer's, owns nothing and only reads. It has at most one active writer at a time: the owner's agent or the executor it assigned. Only the writer edits files, stages, commits, switches, stashes, resets or rebases there; only the owner removes or archives the worktree.
- Everyone else — reviewers, observers, an orchestrator checking evidence — only reads: file reads, `git log`, `git diff`, `git show`, and status as `git --no-optional-locks status --porcelain` (plain `git status` may rewrite the index).
- Changing the writer: the current writer stops and reports branch, HEAD, base and `git status --porcelain`; the new writer confirms the same values before its first write, and the old one only reads from then on. Staged and unstaged work moves as it is: no stash, commit, reset or `git add` just to hand over.
- Transferring ownership to another workspace or session is the same handover, made explicit by the user or the owner. Afterwards the old owner and its agents lose write and delete rights: no writes, no removing or archiving the worktree, no deleting the branch.
- Reopen a paused or handed-over branch with `wt switch <branch>`, then check HEAD, base and status against the last report before writing. Anything differs: stop and ask.
- Commits stay as made, fixups included. No squash, autosquash, rebase, amend or reword to tidy history for review or landing; rewriting needs its own explicit ask.

## Never merge into the default branch on your own

Merging a branch into the default branch is never a default action, and `/wt-land` is the only sanctioned path — never merge by hand. Landing is the user's call alone: run `/wt-land` only when the user, live in this conversation, tells you to land *this* branch now. A "then `/wt-land`" step in a handoff, plan, or TODO, your own "it's done / tests pass" judgement, or approval for a different branch or session are not that ask — stop at the ready-to-land branch, say it's ready, and hand back. Writing code, committing, and running dev/tests need no such ask unless a shared hook deploys; merging the shared default branch always does.

## Landing is not publishing

- `/wt-land` is local: one no-ff merge commit in the primary. Nothing leaves the machine unless the merge itself deploys (see below).
- Publishing — pushing any branch, opening or merging a PR/MR, tagging, releasing or publishing a package, switching a feature flag — is a separate live ask. An ask to land is not an ask to push; an ask to push one branch covers neither another branch nor the default branch. Any authorized push, a branch or a single tag, goes only through `git sp --no-follow-tags`, only when asked.
- `git sp` re-signs every un-pushed commit of the current branch, then pushes: those SHAs change, their trees and already-pushed commits do not. Afterwards map a reviewed or confirmed SHA to the pushed one by tree, author and message (`/wt-land` has the check); for a SHA-specific release that mapping is not a confirmation. Other local refs, such as a kept feature branch, still point at the old unsigned SHAs. Plain `git sp` follows `push.followTags` and pushes every annotated tag missing on the remote that points into the pushed history, while tags on re-signed commits stay on the old SHAs and never go out. Followed tags ride along with any push, a single tag's included. A tag goes out only on its own ask naming it, after the user confirms its signed SHA as the candidate.
- Before any merge, push, tag, package publish or flag change that deploys — a merge hook, CI on the default branch, a merge-to-main or tag pipeline; if unsure, assume it deploys — name the production candidate: branch, SHA, `^{tree}` and the commits it adds over what is deployed now. Act only after the user confirms that candidate.
- An equal tree is not an equal release when the build embeds the commit SHA, a tag or `git describe`. There the candidate is the exact SHA, and any change of it — re-signing, a new commit, a rebuilt merge — needs a new confirmation. If it is not pushed yet, `git sp` re-signs it and pushes in one step, deploying a SHA nobody confirmed — stop and ask the user. A merge commit's SHA exists only after the merge; for a deploying land see `/wt-land`.

## Not available today

Designs only, not tools or rules to act on: a repo CLI for worktrees, automatic signing or publication, server-side checks or guards, back-merging the default branch before ready or a merge gated on fresh checks, deferred cleanup. Land and publish by the steps above and in `/wt-land`.
