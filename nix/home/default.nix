{ self, importApply }:
let
  harness = path: {
    root = "agent-harness";
    inherit path;
  };
  glob = path: harness path // { glob = true; };

  part =
    name: path:
    importApply "homeModules" name path {
      inherit
        self
        harness
        glob
        shared
        ;
    };

  shared = part "shared" ./shared;
  claude = part "claude" ./claude;
  codex = part "codex" ./codex;
  telemetry = part "telemetry" ./telemetry;
in
{
  inherit claude codex telemetry;
  default.imports = [
    shared
    claude
    codex
    telemetry
  ];
}
