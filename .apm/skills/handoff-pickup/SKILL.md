---
name: handoff-pickup
description: Pick up an open handoff file in a new session — stamps consumed metadata and loads the body as context.
---

## Input

The absolute path to a handoff `.md` file (as produced by `/handoff-create`). Optional second token `force` to take a handoff other sessions already hold. Claude Code invokes this as `/handoff-pickup <path>`, Codex as `$handoff-pickup <path>`; both mean the same.

## Run the script

```
bun ~/.agents/skills/handoff-pickup/scripts/handoff-pickup.ts <absolute-path>
```

Run the command outside the project sandbox: handoffs under `~/.agents/handoffs` require host write access.

The script appends the current provider-qualified session reference to the file's `consumed_by` / `consumed_at` lists (inline YAML arrays), sets `status: consumed`, and prints the handoff body to stdout. Unqualified session IDs in legacy handoffs are Claude Code IDs. That body is your starting context — follow its must-read first, then carry out the task.

The optional fields `workspace_id`, `successor_name` and `workspace_title` (see `/handoff-create`) are kept as written. When `workspace_id` is set, stderr names the target workspace; a `warning: this session runs in workspace …` line means the handoff was meant for another Paseo workspace — tell the user before acting on it.

## Already picked up (exit 3)

When `consumed_by` already holds another session and no `force` was passed, the script writes nothing, prints those sessions with timestamps, and exits 3. A handoff already in progress elsewhere is usually one handed to you by mistake, so the exit-3 output is not context — do not start the task. Report who holds it and ask the user whether to take it anyway. Only after they say yes, re-run with `force`:

```
bun ~/.agents/skills/handoff-pickup/scripts/handoff-pickup.ts <absolute-path> force
```

Same session rerunning is a no-op (already in the list, prints the body, no exit 3). The creator picking up its own file is refused with exit 2 — a handoff is not for the session that wrote it.

## Naming without a pickup

For hooks that name the session from its init prompt:

```
bun ~/.agents/skills/handoff-pickup/scripts/handoff-pickup.ts --naming <absolute-path>
bun ~/.agents/skills/handoff-pickup/scripts/handoff-pickup.ts --naming --prompt "<init prompt>"
```

`--prompt` takes the path from a first line `/handoff-pickup <path>` or `$handoff-pickup <path>`. Stdout is one JSON line `{path, source, workspaceId, successorName, workspaceTitle}`; the file is not touched, no session id is needed and no model is called. With `successor_name` in the frontmatter, `source` is `frontmatter`. A legacy handoff without it gives `source: filename`: the name is `🔴 <slug>` from the first five words of the file name, `null` under two words. Malformed metadata exits 1 with empty stdout.
