{
  harness,
  glob,
  shared,
  ...
}:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  heavy =
    let
      version = "0.1.2";
      targets = {
        aarch64-darwin = {
          triple = "aarch64-apple-darwin";
          hash = "sha256-xSjHLkklK1646nY2LguTJxAzKxai0CYh/PnadG99Nec=";
        };
        x86_64-darwin = {
          triple = "x86_64-apple-darwin";
          hash = "sha256-rGGdTgvN5J0REHYbUhdJHi9PRrhz41FpNuNIt+kL6w0=";
        };
      };
      inherit (pkgs.stdenv.hostPlatform) system;
      target = targets.${system};
    in
    lib.optional (targets ? ${system}) (
      pkgs.stdenvNoCC.mkDerivation {
        pname = "heavy";
        inherit version;
        src = pkgs.fetchurl {
          url = "https://github.com/mokevnin/heavy/releases/download/v${version}/heavy-${target.triple}.tar.xz";
          inherit (target) hash;
        };
        installPhase = ''
          install -Dm755 heavy $out/bin/heavy
        '';
        meta.platforms = builtins.attrNames targets;
      }
    );

  shellPrefix =
    let
      inherit (config.nixLink) liveBase;
      root = config.nixLink.roots.agent-harness;
      live =
        if root.live != null then
          root.live
        else if liveBase != null then
          "${liveBase}/agent-harness"
        else
          null;
      scripts = map (base: lib.escapeShellArg "${base}/claude/hooks/heavy-shell-prefix.sh") (
        lib.filter (base: base != null) [
          live
          "${root.pinned}"
        ]
      );
    in
    pkgs.replaceVarsWith {
      name = "claude-shell-prefix";
      src = ./shell-prefix.sh;
      isExecutable = true;
      dontPatchShebangs = true;
      replacements.scripts = lib.concatStringsSep " " scripts;
    };
in
{
  imports = [ shared ];

  options.agentHarness.claude.enable = lib.mkEnableOption "Claude Code user configuration linked from agent-harness";

  config = lib.mkIf config.agentHarness.claude.enable {
    home.packages = heavy;

    home.file.".claude/shell-prefix".source = shellPrefix;

    nixLink.links = {
      "~/.claude/settings.json" = harness "claude/settings.json";
      "~/.claude/agents" = harness "claude/agents";
      "~/.claude/hooks/" = glob "claude/hooks/**";
      "~/.claude/hooks" = glob "shared/hooks/**";

      "~/.local/bin/extract-images" = harness "claude/tools/extract-images";
      "~/.local/bin/cc-trace-compact" = harness "claude/tools/cc-trace/cc-trace-compact.ts";
      "~/.local/bin/cc-trace-break" = harness "claude/tools/cc-trace/cc-trace-break.ts";
      "~/.local/bin/claude-code-patch" = harness "claude/tools/claude-code-patch";
      "~/.local/bin/cc-fork" = harness ".apm/skills/cc-fork/scripts/cc-fork";
      "~/.local/bin/cc-fork-recover" = harness ".apm/skills/cc-fork-recover/scripts/cc-fork-recover";
    };
  };
}
