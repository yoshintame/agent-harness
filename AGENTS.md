# agent-harness

Personal cross-provider skill package (Claude Code, Codex, Cursor), distributed
by APM. Source of truth is `.apm/skills/<name>/`. The trees under
`.claude/skills`, `.agents/skills`, `.cursor/skills` and `apm_modules` are
generated copies — never edit them.

## Before creating or changing any skill — mandatory

Follow both skills. `/create-skill` covers authoring. `/skill-dev` covers the
canonical source and testing through a global `dev-<name>` copy. Invoke them
through the Skill tool when available. Otherwise read both `SKILL.md` files
from the installed skills directory. This is required: the default agent habit
of editing a materialized copy, or installing the package globally to try a
change, corrupts this repo's source-of-truth and global state.

## Publishing

Git rules are in `.agents/project.toml`. Merge only after a clean independent
review. Merging builds release archives and changes no working installation.

## Layout

The repo also holds the agent configuration of this Mac; the originals live
here. Dotfiles import this flake's Home Manager module (`homeModules.default`),
which links the configs into place through the nixLink root `agent-harness`, and
its darwin modules (`darwinModules.default`) for the system-level files.

- `apm.yml`, `.apm/skills/<name>/`, `.apm/prompts/` — the APM skill package.
- `flake.nix`, `nix/darwin/` — nix-darwin modules, off until enabled:
  `claude/` (`agentHarness.claude.enable`; its installer script
  `install-managed-settings.sh` runs as root at the end of activation and
  refuses when the target directory is a symlink or holds another entry that is
  not owned by root, is writable by group or others, or carries an ACL) and
  `codex/` (`agentHarness.codex.enable`, `agentHarness.checkout`).
- `nix/home/` — Home Manager modules, off until enabled: `homeModules.claude`,
  `.codex`, `.telemetry` and `.default` importing all of them (the same set as
  `homeManagerModules`). `default.nix` builds them with the flake's
  `importApply`, which `darwinModules` use too. `shared/` imports the nix-link
  module from the flake input `nix-link`, declares the root `agent-harness`
  (`pinned` is the flake source, `live` is `agentHarness.checkout`) and links
  `~/.apm`, shared tools and `git-flow` commit scripts when `claude` or `codex` is on;
  both of them import it. The links name that root and never set
  `nixLink.defaultRoot`. `claude/` (`agentHarness.claude.enable`: links into
  `~/.claude`, Claude tools in `~/.local/bin`, `~/.claude/shell-prefix`,
  `heavy`), `codex/` (`agentHarness.codex.enable`: links into `~/.codex`, except
  `config.toml`, a regular file where `merge-config.py` sets the keys of the
  store copy of `codex/config.harness.toml` on every activation) and
  `telemetry/` (`agentHarness.telemetry.enable`: the launchd agent
  `agent-telemetry` runs otelcol-contrib with `shared/telemetry/collector.yaml`
  from the store copy, writing `~/.local/state/agent-telemetry`; the agent
  `agent-telemetry-compress-rotated` runs `compress-rotated.sh` hourly and
  compresses the rotated top-level `*-size.jsonl` files with zstd into
  `<file>.zst.tmp`, tests it, flushes it to the drive with `F_FULLFSYNC`
  (`full-fsync.py`), links it to `<file>.zst`, flushes the directory the same
  way and only then removes the source; a stale `.zst.tmp` from an interrupted
  run is redone, an existing `.zst` is never overwritten). Machine values —
  checkout path, MCP secrets, apm and mise wrappers — stay in dotfiles.
- `shared/` — used by both Claude Code and Codex: `prompts/` (`main-session.md`:
  main-session role; `global-rules.md`: rules for every agent in any role,
  linked as both `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`; `paseo.md`:
  rules the `SessionStart` hooks `claude/hooks/session-start.sh` and
  `codex/hooks/main-session.sh` add when `PASEO_AGENT_ID` is set and the
  history does not hold them yet),
  `apm/` (global APM manifest and lock), `hooks/`, `tools/`, `telemetry/`
  (`collector.yaml`: OTLP on 127.0.0.1:4317/4318, file exporters under
  `${env:AGENT_TELEMETRY_DIR}`, which
  the module sets, rotation at 100 MB keeping every old file, and a filter that
  drops listed Codex internal spans from services named `codex*`, plus
  `handle_responses` spans that carry neither `from` nor
  `gen_ai.usage.input_tokens`). The data directory and file names are fixed:
  the restic backup and the Claude `SessionEnd` hook (`session-end.jsonl`)
  depend on them.
- `claude/` — Claude Code only: `settings.json` (main session runs as the
  `orchestrator` agent), `managed-settings.json` (installed by the
  `nix/darwin/claude` module as root-owned
  `/Library/Application Support/ClaudeCode/managed-settings.json`; managed
  values win over `settings.json`, so a value that must survive a broken
  `settings.json` link lives here, and its copy in `settings.json` —
  `cleanupPeriodDays` — is only a fallback for hosts without the module),
  `agent.gitconfig`, `agents/` (`general-purpose` overrides the built-in
  default subagent), `orchestrator/rules.md` (Claude-only
  delegation rules), `hooks/` (with `hooks/lib/`), `tools/`.
  `~/.claude/CLAUDE.md` is `shared/prompts/global-rules.md`: the main session,
  `general-purpose`, `lean` and `reviewer` load it, the built-in `Explore` does
  not. `~/.claude/AGENTS.md` would not do: Claude Code 2.1.357 reads it only as
  a file of the home folder, in sessions below it. The role and the Claude-only
  rules are built into the orchestrator agent, executor rules live in
  `general-purpose`.
- `codex/` — Codex only: `config.harness.toml` (harness keys only: no trust
  paths, plugins, model or MCP entries), `hooks.toml` (hook list with
  harness-relative commands, rendered by the `nix/darwin/codex` module into
  `/etc/codex/requirements.toml`), `hooks/main-session.sh` (on root
  `SessionStart` delivers `shared/prompts/main-session.md`, the Paseo rules and
  the `CLAUDE.md` and `AGENTS.md` files of the folders above the Git root up to
  the home folder, which Claude reads by itself and Codex ignores; a session
  marked `AGENT_HARNESS_CHILD` gets no role; while a copy newer than the last
  compaction is in the transcript it adds nothing, or only the Paseo rules when
  that copy lacks them; `additionalContextLimit` in `hooks.toml` raises the
  default of 2,500 tokens, above which Codex shortens hook text),
  `hooks/heavy-rewrite.sh` (the `PreToolUse` counterpart of the Claude shell
  prefix: classifies the command with `claude/hooks/lib/heavy.bash` and returns
  it with `heavy` inserted as `updatedInput`. Codex runs exec policy and
  approval on the rewritten command, where a rule for the original no longer
  matches, so the hook first runs `codex execpolicy check` on the original —
  the `<shell> -lc|-c <command>` wrapper and every segment's argv — against the
  system, `CODEX_HOME` and project `.codex/rules`, and rewrites only on no match
  or `allow`; a failed check, a `sudo` anywhere in the command or
  `tool_target_is_remote` leave the command alone. Hooks get the Codex process
  environment, not `shell_environment_policy.set`, so the hook takes `HEAVY_DIR`
  from `shell_environment_policy.set` in `$CODEX_HOME/config.toml` and ignores
  an inherited one), `rules/`,
  `instructions/AGENTS.md` (linked as `~/.codex/AGENTS.md`; a symlink to
  `shared/prompts/global-rules.md`, so a rule for Codex alone goes into a hook
  or config, not into this file).
- `paseo/` — Paseo only: `plugins/<id>/` holds Paseo plugins, each a package
  of its own (`package.json`, `bun.lock`, gitignored `node_modules`: run
  `bun install` there; tests `bun test`, `bun run typecheck`). Paseo installs
  a plugin by absolute path (`paseo plugin install <path>`, from a worktree
  with `--id <id>-dev`) and picks up edits with `paseo plugin reload <id>`.
  `plugins/session-opener/` is a screen (`Mod+Shift+O`, Command Center,
  `/open <query>`) that finds Claude Code and Codex sessions, Paseo agents and
  workspaces by name, id or id prefix and opens them; it imports a session
  that is not in Paseo into a workspace on its directory or a new workspace of
  a chosen project, and unarchives an archived agent only on request. Its
  `workspace.create.before` hook marks the temporary title of a new workspace
  for the session namer (`rename-session`, `references/background-naming.md`);
  Paseo waits for this hook and a failure there blocks workspace creation, so it
  stays short and catches every error.
  `run-generator/` is not a plugin: a standalone Bun CLI (own `package.json`,
  `bun test`, `bun run typecheck`, `bun run test:e2e`; usage in its
  `README.md`) that writes a local, git-excluded `paseo.json` from
  `package.json` scripts and mise tasks of the projects listed in its config,
  and provisions new worktrees.
- `scripts/`, `tests/`, `package.json` — repo-level tooling and tests.

Vendor dirs (`claude/`, `codex/`, `paseo/`, `shared/`) sit at the top. A script used by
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
clone), `shared/prompts/main-session.md` and `claude/orchestrator/rules.md`, and
marks it with the sentinel line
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
`shared/hooks/session-title.sh` skip their work when it is set, the Codex role
hook leaves the role out, and `claude/hooks/session-start.sh` leaves the Paseo
rules out. Separate Codex executors use the same marker.

`CLAUDE_CODE_SHELL_PREFIX` in `claude/settings.json` points at
`~/.claude/shell-prefix`, a wrapper in the Nix store that the home module
installs with `agentHarness.claude.enable`. It runs `claude/hooks/heavy-shell-prefix.sh`
from the live clone, else from the pinned copy, else the command unchanged.
Claude Code runs every Bash call, hook, status line and stdio MCP server through
the prefix, so a missing file stops all of them: never point the variable at a
path that only `mise run dot:link` creates, and land the dotfiles side first.
Accepted risk: rolling the home-manager generation back to one without
`~/.claude/shell-prefix` while the live `settings.json` still sets the variable
makes every Claude Code shell command fail with 127. Recover from a normal
terminal with `mise run dot:link` (or `dot:rebuild`) in dotfiles, or remove
`CLAUDE_CODE_SHELL_PREFIX` from `claude/settings.json`.
