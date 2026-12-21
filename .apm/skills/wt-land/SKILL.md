---
name: wt-land
description: Land a branch into the default branch as one no-ff merge commit, then remove its worktree.
---

Run this only when the user explicitly asked to merge or land a branch — never on your own initiative.

## Arguments

- **No argument (default)** → land, then remove the branch's worktree and delete the now-merged branch.
- **`keep`** (`/wt-land keep`) → land only; leave the worktree and branch in place. This is the old behaviour.

## Land the branch as reviewed

- Before any land the branch's writer stops and hands over (`/wt-workflow`); nothing writes in the branch until the land is done.
- Keep every commit, fixups and review follow-ups included. No squash, autosquash, rebase, reorder, amend or reword for presentation, before or after landing.
- Confirm the target: the branch tip must equal the reviewed SHA you reported or the SHA the user named, and its worktree must be clean:

  ```
  git -C <primary> rev-parse --verify '<branch>^{commit}'
  git -C <worktree> --no-optional-locks status --porcelain
  ```

  After an asked-for `git sp` of the branch the tip differs only by signatures. Accept it only if this prints nothing:

  ```
  f='%T %an %ae %ad%n%B'; diff <(git -C <primary> log --topo-order --reverse --format="$f" <base>..<branch>) <(git -C <primary> log --topo-order --reverse --format="$f" <base>..<reviewed-sha>)
  ```

  Another SHA, a non-empty diff or uncommitted work: stop and ask.
- Branch published (`<remote>/<branch>` exists): after the fetch below, `git -C <primary> log --oneline <branch>..<remote>/<branch>` must be empty. Commits only on the remote: stop and ask.

## Does this land deploy

It does when the primary is a served or deployed checkout, something watches its default branch, or one of its hooks deploys. Check `post-merge`, `post-checkout`, `post-commit` and `reference-transaction` with `git -C <primary> rev-parse --path-format=absolute --git-path hooks/<name>`; run it against the primary, since from a worktree a relative `core.hooksPath` resolves to the worktree's copy. If unsure, assume it deploys. In a deploying primary every change of the default branch or its checkout — fast-forward, merge, commit, switch, reset, revert — is a deployment and needs a confirmed candidate, rollback included.

## Check the default branch before landing

Agents sometimes commit to the default branch in the primary and never push. Landing on top would carry those commits out with the next push, re-signed and unreviewed. Before the merge:

```
git -C <primary> fetch <remote>
git -C <primary> log --format='%h %an %ad %s' --date=short @{u}..<default>
```

- A failed fetch is a blocker: report it, never fall back to the stale `@{u}`.
- No remote (`git -C <primary> remote` empty): nothing to fetch, skip this check.
- A remote, but the default branch has no upstream (`'<default>@{u}'` fails): fetch and run the check against `<remote>/<default>`. Skip it only if the fetch succeeded and that ref does not exist, and say so.
- Non-empty: these commits are not from the branch you are landing. List them to the user and ask whether they ship with this land, wait in a separate branch, or get dropped. Land only after the answer.
- Empty and the default branch is behind: `git -C <primary> merge --ff-only <upstream>` (`@{u}` or `<remote>/<default>`) first, so the land sits on the current remote tip. In a deploying primary that fast-forward deploys too: it goes into the candidate.

## Candidate for a deploying land

- Nothing else writes in the primary.
- Name the candidate and get one confirmation before the fast-forward or merge: the default branch SHA now; the target, which is the ff SHA with `git -C <primary> log --oneline <default>..<target>`, or the default branch SHA without an ff; the branch SHA; and the tree from `git -C <primary> merge-tree --write-tree <target> <branch-sha>`. Say that a hook deploys before the merged tree is tested.
- Do not land there, stop and ask instead, when `merge-tree` exits 1 (conflict: no tree to confirm), `git -C <primary> --no-optional-locks status --porcelain` is not empty, or the build embeds the SHA, a tag or `git describe` (the merge SHA exists only after the deploying merge).
- Run by SHA, not by name and not through `wt land`: `git -C <primary> merge --ff-only <target-sha>`, then `git -C <primary> merge --no-ff -m "Merge branch '<branch>'" <branch-sha>`. Right before each, check a clean primary status, the default branch at its expected SHA (before the ff the confirmed one, after it the target), the branch SHA and the `merge-tree` result. Anything else: stop and confirm again.
- After the merge `<merge>^1`, `<merge>^2` and `<merge>^{tree}` must equal the target, the branch SHA and the confirmed tree; otherwise report it. A failed check after a deploying merge: stop and ask; no reset or revert without the user's approval.

## Land

- Merge the confirmed SHA, not the branch name, and test before the merge commit exists. The `wt land` alias (`git -C <primary> merge --no-ff <branch>`) merges by name and commits at once: don't use it.

  ```
  git -C <primary> merge --no-ff --no-commit -m "Merge branch '<branch>'" <branch-sha>
  ```

  Resolve conflicts **in the primary worktree, inside that merge**, run the project's typecheck + tests on the merged tree, then `git -C <primary> commit --no-edit`. If it doesn't build: `git merge --abort` while the merge is uncommitted — the default branch never lands broken.
- In a deploying primary `--no-commit` would change served files without the merge hook: use the committed merge from the candidate section.
- After the commit `<merge>^1`, `<merge>^2` and `<merge>^{tree}` must be the previous default tip, the confirmed SHA and the tested tree. A check that fails once the merge commit exists: stop and ask; no reset, revert or other rollback without the user's approval.
- It is a single **no-ff, no-squash** merge commit, straight into the default branch. Never ff, squash, or rebase.
- Never `wt merge`: its default is squash + rebase + ff, which flattens the branch into the default branch.
- Do NOT pre-merge the default branch into the feature branch first, and don't reach for `git rerere` or a temp worktree. Those only look necessary when the default branch isn't parked in the primary — fix the layout (below) instead.
- Don't push, open or merge a PR, or tag: landing is local, publishing is a separate ask. If a push of the default branch deploys, recap the merge SHA and its `^{tree}` as the candidate. `git sp` re-signs the merge, so only the tree carries over; a build that embeds the SHA needs the user's decision first.

## Clean up after landing (default)

- Skip this entire section if the user passed `keep`. Then just tell them the worktree and branch stay.
- Only the worktree's owner (`/wt-workflow`) cleans up; a reviewer's workspace on the same path is not the owner. Otherwise act as `keep` and tell the owner or the user.
- Re-check right before removing: no active writer is left in the worktree, the branch tip still equals the confirmed SHA, `<merge>^2`, `git -C <worktree> --no-optional-locks status --porcelain` is empty, and `git -C <worktree> --no-optional-locks status --porcelain --ignored` lists only rebuildable artifacts. `-f` deletes ignored files too: anything else there, such as `.env` or local data, stays until the user decides.
- Only clean up once the merge commit exists and the merged tree passed typecheck + tests. Never remove anything after `git merge --abort`, mid-conflict, or a failed build — the point of landing is a clean default branch, and a half-landed branch's worktree must survive for the retry.
- From the primary (default-branch) worktree, remove the branch's worktree and its now-merged branch in one step:
  ```
  wt remove <branch> -f -y --foreground
  ```
  - `wt remove` deletes the worktree and, because the branch is merged, the branch with it. Pass `--no-delete-branch` to keep the branch label; never reach for `-D` (force-delete unmerged) here — a landed branch is always merged.
  - `-f` is required: the worktree holds untracked build artifacts (`node_modules`, generated route trees, etc.) and removal refuses without it.
  - `-y` skips the approval prompt and `--foreground` blocks until it finishes, so you can confirm and report the result.
- Run it with the Bash sandbox disabled (`dangerouslyDisableSandbox: true`). `wt remove` deletes the worktree's admin dir under the primary's `.git/worktrees/`, and the sandbox blocks that with `Operation not permitted` — a sandboxed run removes the worktree directory but leaves a stale `prunable` registration and then fails the branch delete with `cannot delete branch … used by worktree at …`.
- If a sandboxed attempt already left that half-state, recover with the sandbox off: `git -C <primary> worktree prune` to drop the stale registration, then `git -C <primary> branch -d <branch>` to delete the merged branch.
- Run it from the primary, never from inside the worktree you are deleting. Target the branch by name so the current directory is irrelevant.
- The deleted branch is not pushed, but its commits are reachable from the default branch through the merge commit — nothing is lost. Say in the recap that the worktree and branch were removed (or, with `keep`, that they remain).

## The single default-branch worktree is the merge lock

Git allows a branch in one worktree only, so the default branch exists in exactly one place — the primary. Every land funnels through it and serializes; an in-progress merge (conflict resolution) holds it, so two agents cannot land at once. This holds for free while the default branch stays in the primary.

## Recover a broken layout

Symptom: the default branch is checked out nowhere, or the primary sits on a feature branch — `wt switch <default>` refuses (`there's a worktree at the expected path …`), `git worktree list` confirms. While it's homeless, `wt land` and `git worktree add <tmp> <default>` both misfire — the trap that tempts the back-merge / temp-worktree workarounds.

Fix: park the primary back on the default branch. Uncommitted work there is not yours to commit or stash: list it (`git -C <primary> --no-optional-locks status --porcelain`) and ask the user how to move it. Then move that branch into its own worktree and `git switch <default>` in the primary; in a deploying primary that switch deploys and needs a confirmed candidate first. Only then land. worktrunk resolves the default branch from `git config worktrunk.default-branch`.
