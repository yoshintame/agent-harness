# Background naming

`scripts/session-namer.ts` runs from the hook on the first prompt of a top-level session. It skips `AGENT_HARNESS_CHILD` sessions, Paseo child agents (label `paseo.parent-agent-id` or `internal`), Paseo-internal agents (`PASEO_AGENT_ID` without an agent record or `PASEO_WORKSPACE_ID`), resumed sessions and later prompts, and calls no model for them. A missing agent record with a workspace is awaited for 10 seconds before any model call; the job is skipped if it never appears, belongs to a child or records another provider session.

- The provider name is written only while the session is still unnamed.
- A Paseo agent or workspace title is replaced only when it is empty or equals the title Paseo derives from the first prompt (its first non-empty line, whitespace collapsed, at most 60 characters), checked again when the name arrives. Any other title counts as manual and is kept, with or without a status emoji. An agent that already holds a status name lends it to the session.
- A name or workspace title equal to that first line gets a `-task` suffix (`-work` after `task`), so Paseo does not take it for its own derived title.
- `/handoff-pickup <path>` or `$handoff-pickup <path>`: no model. The name comes from the handoff's `successor_name`, the workspace title from `workspace_title`; a handoff without them is named from its filename. A handoff another session already holds in `consumed_by` is skipped unless the prompt ends with `force`.
- Any other prompt: one Anthropic API call. The key is read for that call from the file named by the absolute path `apiKeyFile` in `~/.config/agent-harness/session-naming.json` (also `model`, `fallbackModel`); the file holds the key on one line. Without a usable key file, or on an API error, one `claude -p --model haiku` call names the session silently, and `apiError` in `result.json` keeps the cause.
- A `claude -p` session with `--no-session-persistence` and a Codex thread whose hook input has `transcript_path: null` have no history and get no job.
- Before the write the namer waits up to 30 seconds (`SESSION_NAMING_TRANSCRIPT_WAIT_MS`) for the history of this session, found by the hook path or by session ID, and never writes into a transcript of another session. After the write it reads the name back.
- A final failure posts one macOS notification with the `reason` from `result.json`. If the session has a name by then, the job ends as skipped, without a notification.
- `--status` without a new name keeps a manual Paseo tab title and changes only its emoji. A tab title derived from the first prompt (`promptTitle` in `result.json`) is not manual and takes the session name.

Workspace titles are read from `~/.paseo/projects/workspaces.v2.json`, or `workspaces.json` when the v2 file is absent; archived workspaces are skipped. Jobs and logs live in `~/.local/state/agent-harness/session-naming/<provider>-<session-id>/` (`log`, `result.json`).
