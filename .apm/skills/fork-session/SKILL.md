---
name: fork-session
description: Fork a Claude Code or Codex session through a user message.
---

Pass a quote from the target user message. Shell-quote it as literal text.

Run outside the sandbox in Claude Code and Codex so the command can write to the provider's session store and reach the local Paseo daemon for import. Use `dangerouslyDisableSandbox: true` in Claude Code or `sandbox_permissions: "require_escalated"` in Codex.

```bash
fork-session --match-text '<quoted user message>'
```

Pass `-t` to name the fork. When both provider session variables are set, unset the other provider's variable for this invocation. Text matching takes the first matching earlier user message in the current session and skips the latest user message, which may contain the fork request and quote. In Claude Code, `-m <message-uuid>` selects an exact message.

Codex supports a single plain-text user message at the fork boundary. The fork stops before the selected turn, then adds the full original text to the new thread's model context. The message may be hidden in the UI.

Use `--no-paseo` to skip import or `--workspace <id>` to choose the workspace. By default import uses `PASEO_WORKSPACE_ID` or the workspace of `PASEO_AGENT_ID`. The CLI skips import when it cannot identify a workspace. If import fails, report the fork ID printed on stdout and reuse that fork for any later import.
