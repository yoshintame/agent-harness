{
  self,
  harness,
  shared,
  ...
}:
{
  config,
  lib,
  pkgs,
  ...
}:
{
  imports = [ shared ];

  options.agentHarness.codex.enable = lib.mkEnableOption "Codex user configuration from agent-harness";

  config = lib.mkIf config.agentHarness.codex.enable {
    nixLink.links = {
      "~/.codex/AGENTS.md" = harness "codex/instructions/AGENTS.md";
      "~/.codex/rules/chrome-devtools.rules" = harness "codex/rules/chrome-devtools.rules";
      "~/.codex/rules/paseo.rules" = harness "codex/rules/paseo.rules";
    };

    home.activation.codexConfig = lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ] ''
      run ${
        pkgs.python3.withPackages (ps: [ ps.tomlkit ])
      }/bin/python3 ${./merge-config.py} ${self}/codex/config.harness.toml "$HOME/.codex/config.toml"
    '';
  };
}
