---
name: rename-session
description: Rename the current AI coding session.
---

Let the bundled script validate and write the name. Never edit Claude JSONL or Codex storage directly.

## Format

`<status-emoji> <slug>` or `<status-emoji> <slug> #<N>`

- Status is `active` → `🔴`, `paused` → `🟡`, or `done` → `🟢`. Use an explicit user argument; otherwise default to `active` and infer `done` only from a clear closing signal.
- Slug is 2–5 lowercase English kebab words naming the task. No type prefix.
- `#N` marks a continuation of the same task in a later session; the first continuation is `#2`.

## Rename

A hook names the first prompt in the background, so a status change is the usual call. It keeps the current slug and `#N`, legacy `type/slug` names included. If the user renamed the Paseo tab, the session takes the tab's name:

```bash
bun <skill-dir>/scripts/append-custom-title.ts --status <active|paused|done>
```

Pass a slug only when the user asks for a new name or the session has none (`<skill-dir>` is the directory containing this file):

```bash
bun <skill-dir>/scripts/append-custom-title.ts --status <active|paused|done> [--feature <kebab-feature>] "<kebab-slug>[ #N]"
```

Run outside the project sandbox. The script selects exactly one backend from `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`, reads the matching Paseo agent, writes the provider name, then best-effort updates that agent and seeds its workspace title with `--feature` only when that title is empty or still the temporary one set at creation. Workspace status labels belong to `/rename-workspace`. Paseo absence or failure does not undo a provider rename.

Echo the script's stdout. If it exits non-zero, surface stderr verbatim and do not retry with a mutated name unless the user asks.

`--status done` first runs the uncommitted gate (`session-status.ts --uncommitted`) and refuses with its `Blocking` list while a change this session made stays uncommitted or a commit it made is on no remote. Pass `--leave <abs-path>=<reason>` (repeatable; `stash:<hash>=<reason>` for a stash, `commit:<hash>=<reason>` for an unpushed commit) only for items `/done` already decided to leave; each is echoed as `left uncommitted:`. On refusal, go back to the gate step of `/done` — never add `--leave` just to get past it.

Why a name did or did not appear: [references/background-naming.md](references/background-naming.md).

## Boundaries

Pass no emoji in the positional name; the script owns status mapping. Once a name exists, change its slug only on an explicit request. Existing legacy names are not migrated.
