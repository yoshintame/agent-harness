{ self, harness, ... }:
{ config, lib, ... }:
let
  cfg = config.agentHarness;
in
{
  imports = [ self.inputs.nix-link.homeManagerModules.default ];

  options.agentHarness.checkout = lib.mkOption {
    type = lib.types.nullOr lib.types.str;
    default = null;
    example = "/Users/me/Development/agent-harness";
    description = ''
      Live clone of agent-harness, the live path of the nixLink root
      agent-harness. Links point into it when it exists, otherwise into the
      flake's store copy. Left null, the root has no live path of its own and
      nixLink falls back to <nixLink.liveBase>/agent-harness, or to the store
      copy when liveBase is unset.
    '';
  };

  config = lib.mkIf ((cfg.claude.enable or false) || (cfg.codex.enable or false)) {
    nixLink = {
      enable = true;
      roots.agent-harness = {
        pinned = self;
        live = lib.mkIf (cfg.checkout != null) cfg.checkout;
      };
      links = {
        "~/.apm/apm.yml" = harness "shared/apm/apm.yml";
        "~/.apm/apm.lock.yaml" = harness "shared/apm/apm.lock.yaml";

        "~/.local/bin/chrome-cdp" = harness "shared/tools/chrome-cdp/cli.ts";
        "~/.local/bin/chrome-devtools" = harness "shared/tools/chrome-devtools";
        "~/.config/cd4a/config.json" = harness "shared/tools/chrome-cdp/cd4a.json";
        "~/.local/bin/fork-session" = harness ".apm/skills/fork-session/scripts/fork-session";
        "~/.local/bin/git-commit-atomic" = harness ".apm/skills/git-commit/scripts/git-commit-atomic";
        "~/.local/bin/git-commit-context" = harness ".apm/skills/git-commit/scripts/git-commit-context";
      };
    };
  };
}
