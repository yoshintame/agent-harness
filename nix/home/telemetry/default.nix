{ self, ... }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  stateDir = "${config.home.homeDirectory}/.local/state/agent-telemetry";

  compressRotated = pkgs.writeShellApplication {
    name = "agent-telemetry-compress-rotated";
    runtimeEnv = {
      STATE_DIR = stateDir;
      ZSTD = lib.getExe pkgs.zstd;
      FLOCK = lib.getExe pkgs.flock;
      PYTHON = lib.getExe pkgs.python3Minimal;
      FULL_FSYNC = "${./full-fsync.py}";
    };
    text = builtins.readFile ./compress-rotated.sh;
  };
in
{
  options.agentHarness.telemetry.enable = lib.mkEnableOption "the agent telemetry collector" // {
    description = ''
      Run an OpenTelemetry collector (otelcol-contrib) as the launchd agent
      agent-telemetry, with shared/telemetry/collector.yaml from the flake's
      store copy: OTLP on 127.0.0.1:4317 (gRPC) and 127.0.0.1:4318 (HTTP),
      written to logs.jsonl, traces.jsonl and metrics.jsonl in
      ~/.local/state/agent-telemetry, rotated at 100 MB and never deleted.

      A second launchd agent, agent-telemetry-compress-rotated, compresses the
      rotated *-size.jsonl files at the top of that directory with zstd every
      hour, leaving a file alone when its .zst already exists.
    '';
  };

  config = lib.mkIf config.agentHarness.telemetry.enable {
    home.activation.agentTelemetryState = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      /bin/mkdir -p -m 700 "${stateDir}"
    '';

    launchd.agents = {
      agent-telemetry = {
        enable = true;
        config = {
          ProgramArguments = [
            (lib.getExe' pkgs.opentelemetry-collector-contrib "otelcol-contrib")
            "--config=${self}/shared/telemetry/collector.yaml"
          ];
          EnvironmentVariables.AGENT_TELEMETRY_DIR = stateDir;
          RunAtLoad = true;
          KeepAlive = true;
          StandardOutPath = "/tmp/agent-telemetry.log";
          StandardErrorPath = "/tmp/agent-telemetry.err";
        };
      };

      agent-telemetry-compress-rotated = {
        enable = true;
        config = {
          ProgramArguments = [ (lib.getExe compressRotated) ];
          StartInterval = 3600;
          RunAtLoad = true;
          ProcessType = "Background";
          LowPriorityIO = true;
          Nice = 10;
          StandardOutPath = "/tmp/agent-telemetry-compress-rotated.log";
          StandardErrorPath = "/tmp/agent-telemetry-compress-rotated.err";
        };
      };
    };
  };
}
