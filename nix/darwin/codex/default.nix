self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.agentHarness;
  pinned = "${self}";
  harness =
    if cfg.checkout == null then
      pinned
    else if builtins.pathExists "${cfg.checkout}/codex/hooks.toml" then
      cfg.checkout
    else
      lib.warn "agent-harness: no codex/hooks.toml in ${cfg.checkout}, using the pinned agent-harness" pinned;

  withHarness = hook: hook // { command = "${harness}/${hook.command}"; };

  requirements = {
    hooks = lib.mapAttrs (
      _: map (group: group // { hooks = map withHarness group.hooks; })
    ) (lib.importTOML "${harness}/codex/hooks.toml").hooks;
  };
in
{
  options.agentHarness = {
    checkout = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/Users/me/Development/agent-harness";
      description = "Live clone of agent-harness. Codex hooks run from it when it has codex/hooks.toml, otherwise from the flake's store copy.";
    };

    codex.enable = lib.mkEnableOption "Codex requirements with agent-harness hooks";
  };

  config = lib.mkIf cfg.codex.enable {
    environment.etc."codex/requirements.toml".source =
      (pkgs.formats.toml { }).generate "codex-requirements.toml"
        requirements;
  };
}
