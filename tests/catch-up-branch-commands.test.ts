import { expect, test } from 'bun:test'
import {
  branchMatcher,
  createdBranches,
  outputMarker,
  writesBranch,
} from '../.apm/skills/catch-up/scripts/lib/branch-commands.ts'

test('the new-branch argument of every create and rename form is the created branch', () => {
  expect(
    [
      'git checkout -b feat/x',
      'git -C /repo checkout -q -B feat/x origin/main',
      'git switch -c feat/x',
      'git switch --create=feat/x main',
      'git -c core.x=1 switch -C feat/x',
      'git branch -m feat/old feat/x',
      'git branch -M feat/x',
      'git worktree add -b feat/x ../wt main',
      'wt switch --create feat/x -b main -x claude',
      'cd /repo && wt switch -c feat/x',
    ].map(createdBranches),
  ).toEqual(Array.from({ length: 10 }, () => ['feat/x']))
})

test('start points, rename sources and plain switches create nothing', () => {
  expect(
    [
      'git checkout -b feat/x-followup feat/x',
      'git branch -m feat/x feat/x-old',
      'git switch feat/x',
      'git checkout feat/x',
      'wt switch feat/x',
      'wt switch -b feat/x feat/y',
      'git worktree add ../wt feat/x',
      'echo "git checkout -b feat/x"',
    ].map(createdBranches),
  ).toEqual([['feat/x-followup'], ['feat/x-old'], [], [], [], [], [], []])
})

test('only git commands that write a branch, wrappers and wt count as branch writers', () => {
  expect(
    [
      'git commit -qm wip',
      'cd /w; git-commit-atomic -C "$PWD" --no-edit "msg"',
      'C=git-commit-atomic; $C -C "$PWD" --no-edit "msg"',
      'git -C /w merge --no-ff feat/x',
      'git rebase origin/main',
      'wt merge',
      'git log --grep commit',
      'rg -n "git commit" notes',
      'git-commit-context',
      'cat log | grep "[feat/x abc1234]"',
    ].map(writesBranch),
  ).toEqual([true, true, true, true, true, true, false, false, false, false])
})

test('commit and create markers are recognised only at the start of a line', () => {
  expect(outputMarker('hook ok\n[feat/x 1234abc] msg', 'feat/x')).toBe('commit')
  expect(outputMarker('[feat/x (root-commit) 1234abc] msg', 'feat/x')).toBe('commit')
  expect(outputMarker("Switched to a new branch 'feat/x'", 'feat/x')).toBe('create')
  expect(outputMarker('path.jsonl:[feat/x 1234abc] msg', 'feat/x')).toBeNull()
  expect(outputMarker("x Switched to a new branch 'feat/x'", 'feat/x')).toBeNull()
  expect(outputMarker('[feat/x-followup 1234abc] msg', 'feat/x')).toBeNull()
})

test('branch names match only on token boundaries, including their worktree-dir form', () => {
  const m = branchMatcher(['feat/x', 'stage-1'])
  expect(
    [
      'on feat/x now',
      'origin/feat/x',
      'feat/x-followup',
      'myfeat/x',
      '/wt/repo/feat-x/src',
      'release stage-1.4',
      'done with stage-1.',
    ].map((t) => m.match(t)),
  ).toEqual([['feat/x'], ['feat/x'], [], [], ['feat/x'], [], ['stage-1']])
})
