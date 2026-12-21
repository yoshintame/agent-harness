---
name: worktree-open
description: Link the current session into its worktree and open it in VSCode.
---

# /worktree-open

Run from a session whose cwd is a git worktree. One command does both steps:

```
bun <skill-dir>/scripts/link-and-open.ts
```

It hardlinks the current session (`$CLAUDE_CODE_SESSION_ID`, found anywhere via
the linker's scan-fallback) into **this worktree's** project folder via
`link-session-jsonl` — so the session shows in the worktree window's native
picker — then opens VSCode on the worktree with `open -a "Visual Studio Code"`
(`code` is unusable: it needs `VSCODE_IPC_HOOK_CLI`, absent in the hook env;
`open` is allowed unsandboxed via the `bun *link-and-open.ts` exclusion). Idempotent.

Relay the script's `worktree-open:` summary lines verbatim. If it prints
`cwd is the main checkout`, you are not in a worktree and nothing was linked.

Opening the window does not move writing: this session stays the worktree's
writer. Before the session is resumed in VSCode, stop writing here and report
HEAD and `git status --porcelain` for the resumed copy to confirm.
