{
  description = "Agent configuration for Claude Code and Codex, with nix-darwin modules for its system-level files and a Home Manager module for its user files";

  inputs.nix-link.url = "github:yoshintame/nix-link/v0.1.0";

  outputs =
    { self, ... }:
    let
      importApply = class: name: path: args: {
        key = "agent-harness#${class}.${name}";
        _file = path;
        imports = [ (import path args) ];
      };
    in
    {
      darwinModules = {
        claude = importApply "darwinModules" "claude" ./nix/darwin/claude self;
        codex = importApply "darwinModules" "codex" ./nix/darwin/codex self;
        default.imports = [
          self.darwinModules.claude
          self.darwinModules.codex
        ];
      };

      homeModules = import ./nix/home { inherit self importApply; };
      homeManagerModules = self.homeModules;
    };
}
