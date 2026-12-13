# agent-harness

Personal cross-provider skill package (Claude Code, Codex, Cursor), distributed
by APM. Source of truth is `.apm/skills/<name>/`. The trees under
`.claude/skills`, `.agents/skills`, `.cursor/skills` and `apm_modules` are
generated copies — never edit them.

## Before creating or changing any skill — mandatory

Invoke `/skill-dev` (via the Skill tool) and follow it. It owns editing the
canonical source, authoring content through `/create-skill`, and testing the
change as a global `dev-<name>` copy. This is required: the default agent habit
of editing a materialized copy, or installing the package globally to try a
change, corrupts this repo's source-of-truth and global state.

## Layout

The repo also holds the agent configuration of this Mac; the originals live
here. Dotfiles link the configs into place through the `agent-harness` nixLink
root and import this flake's darwin modules (`darwinModules.default`) for the
system-level files.

- `apm.yml`, `.apm/skills/<name>/`, `.apm/prompts/` — the APM skill package.
- `flake.nix`, `nix/darwin/` — nix-darwin modules, off until enabled:
  `claude/` (`agentHarness.claude.enable`; its installer script
  `install-managed-settings.sh` runs as root at the end of activation and
  refuses when the target directory is a symlink or holds another entry that is
  not owned by root, is writable by group or others, or carries an ACL) and
  `codex/` (`agentHarness.codex.enable`, `agentHarness.checkout`).
- `shared/` — used by both Claude Code and Codex: `apm/` (global APM manifest
  and lock), `hooks/`, `tools/`.
- `claude/` — Claude Code only: `settings.json` (main session runs as the
  `orchestrator` agent), `managed-settings.json` (installed by the
  `nix/darwin/claude` module as root-owned
  `/Library/Application Support/ClaudeCode/managed-settings.json`; managed
  values win over `settings.json`, so a value that must survive a broken
  `settings.json` link lives here, and its copy in `settings.json` —
  `cleanupPeriodDays` — is only a fallback for hosts without the module),
  `agent.gitconfig`, `agents/` (`general-purpose` overrides the built-in
  default subagent), `orchestrator/rules.md`,
  `instructions/dev-profile.md`, `hooks/` (with `hooks/lib/`), `tools/`.
  There is no global `CLAUDE.md`: orchestrator rules live in its agent,
  executor rules in `general-purpose`.
- `codex/` — Codex only: `config.toml`, `hooks.toml` (hook list with
  harness-relative commands, rendered by the `nix/darwin/codex` module into
  `/etc/codex/requirements.toml`), `rules/`, `instructions/AGENTS.md` (linked
  as `~/.codex/AGENTS.md`).
- `scripts/`, `tests/`, `package.json` — repo-level tooling and tests.

Vendor dirs (`claude/`, `codex/`, `shared/`) sit at the top. A script used by
one skill lives in that skill's `scripts/`; `tools/` is only for things shared by
several skills, hooks or services.

Home paths in config: write `~/` only where the tool expands it. Outside hook
commands, `$HOME` and `${HOME}` are never expanded in these files.

| Field | Expands `~/`? | Checked on |
|---|---|---|
| Claude `permissions` `Read(…)`/`Edit(…)` rules, also as sandbox deny paths | yes | Claude Code 2.1.322, isolated probe |
| Claude `permissions.additionalDirectories` | yes | Claude Code 2.1.322, isolated probe |
| Claude `sandbox.filesystem` paths | yes | Claude Code 2.1.322, live sandbox config |
| Claude `env` | no, value passed as is | Claude Code 2.1.322, isolated probe |
| Claude `sandbox.env` | not probed, keep absolute | — |
| `trustedDirectories` (read by `cross-repo-claude-md.sh`) | no | the hook compares strings |
| Codex `sandbox_workspace_write.writable_roots` | yes | Codex 0.166, isolated probe |
| Claude hook `command` | yes, it runs through a shell (settings use `$HOME/.claude/hooks/…`, which the shell also expands) | Claude Code 2.1.322, live hooks |
| Codex hook `command` in `codex/hooks.toml` | no `~/`: commands are harness-relative and the `nix/darwin/codex` module makes them absolute | `nix/darwin/codex` |

`Write(path)` permission rules never match; `Edit(path)` covers the Write tool.

`vendor/claude-code/` is generated from local Claude Code session transcripts by
`bun scripts/vendor-claude-code.ts` (system prompt, built-in general-purpose
subagent prompt, `/code-review` and `/security-review` recipes, the built-in
`artifact-*` skill texts) for reference and diffing. Its modules live in
`scripts/vendor/`; `--dry-run [--out <dir>]` writes a plain export elsewhere and
leaves `vendor/` alone. `vendor/` is gitignored
because the texts are Anthropic's proprietary content: never commit them here.

On this Mac `vendor/` is a clone of the private `yoshintame/claude-code-vendor`
(vendor-branch scheme). Branch `upstream` holds one commit per Claude Code
version with the export as is; branch `main` — the checked-out one — holds my
edits to `claude-code/system-prompt.md`, made as ordinary commits. The script
writes the export onto `upstream` through a temporary worktree, commits
`upstream: Claude Code <version>` if anything changed and merges `upstream` into
`main`; on a conflict it aborts the merge, leaves `main` untouched and exits
non-zero — resolve with `git -C vendor merge upstream`. Without the clone (any
other install) the script just writes a plain upstream export into
`vendor/claude-code/`.

`scripts/build-orchestrator.ts` builds the gitignored `claude/agents/orchestrator.md`
from `vendor/claude-code/system-prompt.md` (the `main` branch when `vendor/` is a
clone) and `claude/orchestrator/rules.md`, and marks it with the sentinel line
`<!-- agent-harness:orchestrator -->` so the transcript scan skips its prompt. The
`SessionStart` hook `claude/hooks/orchestrator-refresh.sh` notices a new
`claude --version` and starts `scripts/refresh-orchestrator.ts` in the background
once per version (log: `~/.claude/logs/orchestrator-refresh.log`); that script
checks the vendor clone, captures the prompt with the main session's model,
merges and rebuilds, and leaves a result the hook reports in the next session.
After a rules change run `build-orchestrator.ts` by hand.

The capture session, `artifact-publish` and the Paseo reviewers of
`run-reviewer.ts` (through the `env` of `agents.create`) get
`AGENT_HARNESS_CHILD=1`; the refresh hook and
`shared/hooks/session-title.sh` exit at once when it is set.

`CLAUDE_CODE_SHELL_PREFIX` in `claude/settings.json` points at
`~/.claude/shell-prefix`, a wrapper in the Nix store that the dotfiles
`agent-harness` module installs. It runs `claude/hooks/heavy-shell-prefix.sh`
from the live clone, else from the pinned copy, else the command unchanged.
Claude Code runs every Bash call, hook, status line and stdio MCP server through
the prefix, so a missing file stops all of them: never point the variable at a
path that only `mise run dot:link` creates, and land the dotfiles side first.
Accepted risk: rolling the home-manager generation back to one without
`~/.claude/shell-prefix` while the live `settings.json` still sets the variable
makes every Claude Code shell command fail with 127. Recover from a normal
terminal with `mise run dot:link` (or `dot:rebuild`) in dotfiles, or remove
`CLAUDE_CODE_SHELL_PREFIX` from `claude/settings.json`.
