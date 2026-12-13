self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  install = pkgs.writeShellApplication {
    name = "claude-managed-settings";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.diffutils
      pkgs.findutils
    ];
    runtimeEnv = {
      SOURCE = "${self}/claude/managed-settings.json";
      TARGET = "/Library/Application Support/ClaudeCode/managed-settings.json";
    };
    text = builtins.readFile ./install-managed-settings.sh;
  };
in
{
  options.agentHarness.claude.enable =
    lib.mkEnableOption "Claude Code managed settings from agent-harness"
    // {
      description = ''
        Install claude/managed-settings.json from the flake's store copy as
        /Library/Application Support/ClaudeCode/managed-settings.json (regular
        file, root:wheel 0644, no ACL; directory root-owned 0755 with its ACL
        removed) at the end of every activation, after the other
        postActivation fragments (lib.mkAfter), replacing it atomically when it
        differs or carries an ACL.

        Claude Code also reads managed-settings.d/, managed-mcp.json and
        CLAUDE.md from that directory, so the install fails with an error,
        before replacing managed-settings.json, when the directory is a symlink
        or any entry under it other than managed-settings.json is not owned by
        root, is writable by group or others, or carries an ACL. Such entries
        are never changed or deleted; fixing or removing them is left to the
        user.

        A refusal still fails the activation, after everything else in it has
        been applied: /run/current-system stays on the previous generation and
        darwin-rebuild reports the failure.

        Turning the option off stops managing the file and deletes nothing: an
        installed copy stays in place, because a file at that path cannot be
        proven to be ours. Remove it by hand with sudo when it is no longer
        wanted.
      '';
    };

  config = lib.mkIf config.agentHarness.claude.enable {
    system.activationScripts.postActivation.text = lib.mkAfter (lib.getExe install);
  };
}
