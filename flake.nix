{
  description = "Agent configuration for Claude Code and Codex, with nix-darwin modules for its system-level files";

  outputs =
    { self }:
    let
      importApply = name: path: {
        key = "agent-harness#darwinModules.${name}";
        _file = path;
        imports = [ (import path self) ];
      };
    in
    {
      darwinModules = {
        claude = importApply "claude" ./nix/darwin/claude;
        codex = importApply "codex" ./nix/darwin/codex;
        default.imports = [
          self.darwinModules.claude
          self.darwinModules.codex
        ];
      };
    };
}
