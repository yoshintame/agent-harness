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

The first prompt of a session is named in the background by the `UserPromptSubmit` hook, so a status change is the usual call. It keeps the current slug and `#N`, legacy `type/slug` names included:

```bash
bun <skill-dir>/scripts/append-custom-title.ts --status <active|paused|done>
```

Pass a slug only when the user asks for a new name or the session has none (`<skill-dir>` is the directory containing this file):

```bash
bun <skill-dir>/scripts/append-custom-title.ts --status <active|paused|done> [--feature <kebab-feature>] "<kebab-slug>[ #N]"
```

Run outside the project sandbox. The script selects exactly one backend from `CODEX_THREAD_ID` or `CLAUDE_CODE_SESSION_ID`, writes the provider name, then best-effort updates the matching Paseo agent and seeds its workspace title with `--feature` only when that title is empty. Workspace status labels belong to `/rename-workspace`. Paseo absence or failure does not undo a provider rename.

Echo the script's stdout. If it exits non-zero, surface stderr verbatim and do not retry with a mutated name unless the user asks.

`--status done` first runs the uncommitted gate (`session-status.ts --uncommitted`) and refuses with its `Blocking` list while a change this session made stays uncommitted or a commit it made is on no remote. Pass `--leave <abs-path>=<reason>` (repeatable; `stash:<hash>=<reason>` for a stash, `commit:<hash>=<reason>` for an unpushed commit) only for items `/done` already decided to leave; each is echoed as `left uncommitted:`. On refusal, go back to the gate step of `/done` — never add `--leave` just to get past it.

## Background naming

`scripts/session-namer.ts` runs from the hook on the first prompt of a top-level session. It skips `AGENT_HARNESS_CHILD` sessions, Paseo child agents (label `paseo.parent-agent-id` or `internal`), resumed sessions and later prompts, and calls no model for them.

- The provider name is written only while the session is still unnamed.
- A Paseo agent or workspace title is replaced only when it is empty or equals the title Paseo derives from the first prompt (its first non-empty line, whitespace collapsed, at most 60 characters), checked again when the name arrives. Any other title counts as manual and is kept, with or without a status emoji. An agent that already holds a status name lends it to the session.
- A name or workspace title equal to that first line gets a `-task` suffix (`-work` after `task`), so Paseo does not take it for its own derived title.
- `/handoff-pickup <path>` or `$handoff-pickup <path>`: no model. The name comes from the handoff's `successor_name`, the workspace title from `workspace_title`; a handoff without them is named from its filename.
- Any other prompt: one Anthropic API call with the key from `op run`. The `op://` reference comes from `SESSION_NAMING_OP_REF` or `opReference` in `~/.config/agent-harness/session-naming.json` (also `opAccount`, `model`, `fallbackModel`). Without a reference, or when the call fails, it falls back to `claude -p --model haiku` and posts a macOS notification.

Jobs and logs live in `~/.local/state/agent-harness/session-naming/<provider>-<session-id>/` (`log`, `result.json`).

## Boundaries

Pass no emoji in the positional name; the script owns status mapping. Once a name exists, change its slug only on an explicit request. Existing legacy names are not migrated.
