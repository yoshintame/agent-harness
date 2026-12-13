# Agent Skills

Personal cross-provider skills managed by APM.

The source of truth lives in `.apm/skills/`. APM deploys the same skills to Claude Code and Codex; Cursor discovers those provider directories directly.

## Nix

`flake.nix` exposes nix-darwin modules for the system-level files, off until enabled:

- `darwinModules.claude` (`agentHarness.claude.enable`) installs `claude/managed-settings.json` from the flake's store copy as a root-owned `/Library/Application Support/ClaudeCode/managed-settings.json` without an ACL at the end of activation, after the other `postActivation` fragments, and removes any ACL from the directory. It carries only what must survive a broken user `settings.json`. Claude Code reads other managed files from that directory too (`managed-settings.d/`, `managed-mcp.json`, `CLAUDE.md`), so the install fails with an error when the directory is a symlink or holds an entry that is not owned by root, is writable by group or others, or carries an ACL; it never changes or deletes such entries. A refusal still fails the activation after everything else in it has been applied: `/run/current-system` stays on the previous generation and `darwin-rebuild` reports the failure. Disabling the module stops managing the file without deleting it; remove an installed copy by hand with `sudo rm`.
- `darwinModules.codex` (`agentHarness.codex.enable`) renders `codex/hooks.toml` into `/etc/codex/requirements.toml` with absolute hook paths: from `agentHarness.checkout` when that clone has the file, otherwise from the store copy.
- `darwinModules.default` imports both.
