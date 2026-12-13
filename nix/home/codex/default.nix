{ harness, shared, ... }:
{ config, lib, ... }:
{
  imports = [ shared ];

  options.agentHarness.codex.enable = lib.mkEnableOption "Codex user configuration linked from agent-harness";

  config = lib.mkIf config.agentHarness.codex.enable {
    nixLink.links = {
      "~/.codex/AGENTS.md" = harness "codex/instructions/AGENTS.md";
      "~/.codex/config.toml" = harness "codex/config.toml";
      "~/.codex/rules/chrome-devtools.rules" = harness "codex/rules/chrome-devtools.rules";
      "~/.codex/rules/paseo.rules" = harness "codex/rules/paseo.rules";
    };

    home.file.".codex/config.toml".force = true;
  };
}
