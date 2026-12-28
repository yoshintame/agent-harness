# Agent Skills

Personal cross-provider skills managed by APM.

The source of truth lives in `.apm/skills/`. APM deploys the same skills to Claude Code and Codex; Cursor discovers those provider directories directly.

## Nix

`flake.nix` exposes nix-darwin modules for the system-level files, off until enabled:

- `darwinModules.claude` (`agentHarness.claude.enable`) installs `claude/managed-settings.json` from the flake's store copy as a root-owned `/Library/Application Support/ClaudeCode/managed-settings.json` without an ACL at the end of activation, after the other `postActivation` fragments, and removes any ACL from the directory. It carries only what must survive a broken user `settings.json`. Claude Code reads other managed files from that directory too (`managed-settings.d/`, `managed-mcp.json`, `CLAUDE.md`), so the install fails with an error when the directory is a symlink or holds an entry that is not owned by root, is writable by group or others, or carries an ACL; it never changes or deletes such entries. A refusal still fails the activation after everything else in it has been applied: `/run/current-system` stays on the previous generation and `darwin-rebuild` reports the failure. Disabling the module stops managing the file without deleting it; remove an installed copy by hand with `sudo rm`.
- `darwinModules.codex` (`agentHarness.codex.enable`) renders `codex/hooks.toml` into `/etc/codex/requirements.toml` with absolute hook paths: from `agentHarness.checkout` when that clone has the file, otherwise from the store copy.
- `darwinModules.default` imports both.

`homeModules` (alias `homeManagerModules`) are the Home Manager modules for the user files, off until enabled: `claude`, `codex` and `telemetry`, and `default` importing all three. `claude` and `codex` bring the [nix-link](https://github.com/yoshintame/nix-link) module from its `nix-link` input; a consumer that uses nix-link too sets `inputs.agent-harness.inputs.nix-link.follows = "nix-link"`. `agentHarness.checkout` is the live clone the links point into; without it they point into the store copy, or into `<nixLink.liveBase>/agent-harness` when the consumer sets `liveBase`.

- `agentHarness.claude.enable` links `claude/settings.json`, `claude/agents`, the rules shared with Codex (`shared/prompts/global-rules.md` as `~/.claude/CLAUDE.md`), the Claude and shared hooks and the Claude tools, and installs `~/.claude/shell-prefix` and `heavy`.
- `agentHarness.codex.enable` links `codex/rules/` and `codex/instructions/AGENTS.md` (a symlink to the same `shared/prompts/global-rules.md`), and on every activation sets the keys of the store copy of `codex/config.harness.toml` in `~/.codex/config.toml`, a regular file. Each top-level key, or direct key of a table (such as `shell_environment_policy.set`), is replaced as a whole; keys the source does not name stay. The previous content goes to `config.toml.bak` beside it.
- Either of them links the global APM manifest and lock and the shared tools.
- `agentHarness.telemetry.enable` runs an OpenTelemetry collector as the launchd agent `agent-telemetry` with `shared/telemetry/collector.yaml`, writing `~/.local/state/agent-telemetry`, and compresses rotated files there with zstd every hour.
