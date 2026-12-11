---
name: nix-style
description: User's Nix conventions and tooling.
---

# Nix style

Patch to default Nix generation in the user's flakes (dotfiles, lasthaze-homelab, nix-stencil and their consumers). A project's own `CLAUDE.md` wins over this file.

## Rules (DO / DON'T)

| Area | DO | DON'T |
|---|---|---|
| Scripts | the script is its own file beside the module (`homelab-restore.sh`, `healthcheck.pl`), wired in Nix | a shell body inline in `''…''` of a `.nix` file |
| Secret files | nix-stencil: `stencil.files`, `stencil.namespaces`, `stencil.refs` | `sops.templates` / `sops.placeholder` by hand |
| Services | the nixpkgs module first (`services.restic.backups`, `services.restic.server`); override its units only for what it lacks | own `systemd.services` that redo what a module already does |
| Many similar units | one data table, units derived from it with `lib.mapAttrs'` | near-identical unit literals; reading data back out of an argv list |
| `ExecStart` from a list | `utils.escapeSystemdExecArgs [ … ]` — escapes `%` and `$` | `lib.escapeShellArgs` or hand-joined strings (`5%` is a systemd specifier) |
| Binaries | `lib.getExe pkgs.curl`, `lib.getExe' pkgs.util-linux "flock"` | `"${pkgs.curl}/bin/curl"` |
| Shared helpers and repo files | built once and handed to modules through `specialArgs` (`myLib` in dotfiles: hosts, Home Manager `extraSpecialArgs`, `mkFlake { specialArgs; }`); `_module.args` only in a module library whose flake does not own `specialArgs` (homelab `homelabLib`, `infraSecrets`, `stencilLib`), and never for a value that computes `imports` or the declaration of an option: that recurses, while a lazy use in `config` or in an option `default` works | `import ../../../lib/x.nix`, `../../secrets/infra.yaml` at varying depth, a second `import ./lib` |
| Data of another host | `hosts/<host>/facts.nix`, imported once in the flake `let`, passed through `specialArgs` | `import ./facts.nix` inside a host, or a second import per consumer |
| Formatting | `nix fmt` (treefmt: nixfmt-rfc-style, deadnix, statix) | formatting by hand |

## Scripts as files

```nix
pkgs.writeShellApplication {
  name = "homelab-restore";
  runtimeInputs = [ pkgs.jq pkgs.coreutils ];
  runtimeEnv = { SPEC = spec; };
  text = builtins.readFile ./homelab-restore.sh;
}
```

Values the script needs go in `runtimeEnv` or arguments, not through string interpolation into the script body. `writeShellApplication` runs shellcheck at build and `set -euo pipefail`, so read optional systemd variables as `${SERVICE_RESULT:-}`.

## nix-stencil

`github:yoshintame/nix-stencil`, module `nixosModules.default` (and the Home Manager one in dotfiles). A template is the app's config file as is, with holes:

| Hole | Becomes |
|---|---|
| `~{{key}}` | secret `key` of the file's `namespace` (by default the directory of its `sopsFile`) |
| `~{{ns/key}}` | secret `key` of namespace `ns`, e.g. `~{{infra/restic-homelab-b2-key-id}}` |
| `~~{{key}}` | literal `~{{key}}` |
| `@var@` | Nix value from `vars`, camelCase name |

```nix
stencil.files."~/.config/resticprofile/homelab.env" = {
  template = ./config/homelab.env.tmpl;
  sopsFile = ./secrets.yaml;
  vars.hubClient = cfg.hub.client;
};
services.foo.passwordFile = config.stencil.refs.app.API_TOKEN;
```

- A hole has no `{`, `}` or newline inside, and spaces belong to the key: `~{{ key }}` names ` key ` and fails as missing. A literal `~` right before a hole goes through a var: `@tilde@~{{key}}`.
- A hole that names a key missing from the sops file fails evaluation, not activation. A branch that adds a hole does not pass `nix flake check` until the user adds the key; the agent never creates or decrypts secrets. `content` still evaluates then, with an internal unresolved marker: a test checks the template text or `path`, never that marker.
- `${…}` is not a hole and stays as is, so shell, compose and JS text in a template needs no escape. The `{{` keeps betterleaks quiet on `PASSWORD=~{{key}}`; never add a betterleaks allowlist for holes.
- A key is any string key of the sops file except one with `/` (sops-nix reads it as nesting), so an existing kebab-case file becomes a namespace without renaming keys; its refs are quoted: `config.stencil.refs.<ns>."some-key"`. Code that parses or prints a `key` / `ns/key` reference uses `parseRef` / `formatRef` from the nix-stencil `lib` (`stencilLib` in homelab), never its own regex or concatenation.
- Declaring a namespace installs every key of its file as `<ns>/<key>`. Declare it where a template needs it — the file's own `sopsFile` and `namespace` — not globally; a module that still reads the same key through raw `sops.secrets` installs it twice until it moves to `stencil.refs`.
- Values are inserted verbatim. A secret with quotes or backslashes goes by path through `stencil.refs`, not into a template.
- `stencil.namespaces.<ns>.env.enable` gives an env file of every key of the namespace that is a variable name (`.env.path`); other keys stay out with a warning.
- Nix code reads a rendered file through `stencil.files.<id>.path` or the option that exposes it. Set `name` only when something outside Nix, such as a runbook command, uses the old `/run/secrets/rendered/<name>` path of a replaced `sops.templates` entry.

## nix-link

A native Home Manager module (`home.file` + `mkOutOfStoreSymlink`) from the flake `github:yoshintame/nix-link`: configs are live symlinks into a checkout, not store copies (a root without its clone is the exception, see roots below). dotfiles pin v0.1.0 and import `inputs.nix-link.homeManagerModules.default`. The module has `key = "nix-link"`, so of several imported copies only the first loads, even at another revision: keep one revision with `follows` (dotfiles: `agent-harness.inputs.nix-link.follows = "nix-link"`). Home Manager links go through nix-link; dotbot remains only for the Windows-side links of lasthaze-gaming (`hosts/lasthaze-gaming/windows/links.yaml`).

```nix
nixLink.links = {
  "~/.config/x" = "modules/home/x/config";
  "~/.config/y/" = { path = "modules/home/y/config/**"; glob = true; };
  "~/.config/karabiner/karabiner.json" = { root = "karabiner-config"; path = "build/karabiner.json"; };
  "~/.hammerspoon".root = "hammerspoon-config";
};
```

- `path` is relative to a root, `nixLink.roots.<name> = { pinned; live; }`; without `root` it is `dotfiles`. dotfiles' `modules/home-manager.nix` declares only its own roots: `dotfiles` (`live = flakeRoot`), `karabiner-config` and `hammerspoon-config` (`pinned = inputs.<name>`). The `agent-harness` root is declared by the Home Manager module of `agent-harness` itself (`nix/home/shared`), with `pinned = self` and `live = agentHarness.checkout`; dotfiles only set `agentHarness.checkout`. A root links its live path (`live`, else `<nixLink.liveBase>/<name>`) when one is set and it exists or the root has no `pinned`; otherwise the `pinned` store copy, with an eval warning only if a live path was set; with neither, eval throws. lasthaze-mbp sets `nixLink.liveBase` to `~/Development/yoshintame`, so `karabiner-config` and `hammerspoon-config` link live into their clones there when present: edit the clone, no bump needed. A file of a component goes through `root`, never `"${inputs.x}/…"` or a literal clone path.
- A folder link points at the folder itself, so files the tool writes there land in the repo. Use a glob link (real folder, per-file links) where the tool writes into its config directory.
- A folder link sees new files at once. A glob link lists files at eval, so a new file, like a changed `nixLink.links`, needs `mise run dot:link` (no sudo, no `git add`: eval reads the live tree under `--impure`). `mise run dot:rebuild` (sudo, `git add -A`) is for the system layer, packages and sops. The `nixLink.links` declarations of a component's own module (`agent-harness/nix/home/`) are evaluated from the pinned input: adding or changing one needs a pushed commit, a bump of the `agent-harness` input in dotfiles (rev in the `flake.nix` URL, `flake.lock`), then `dot:link`. Their targets still point into the clone (`live = agentHarness.checkout`), so a new file under one of its globs (`claude/hooks/**`) needs only `dot:link`.
- Do not put an editable config through `home.file.<x>.source = ./x`: it lands read-only in the store.

## Modules

- dotfiles: `myLib.mkModule config "<name>" { … }` declares `my.<name>.enable`; the host turns it on in `hosts/<host>/manifest.nix` with `myLib.enableList [ … ]`.
- lasthaze-homelab: options under `homelab.*`, off by default (`lib.mkEnableOption`), the host enables them in dotfiles; schema tests in `tests/schema/<area>.nix` with `expect` and `rejects`, registered in `parts/checks.nix`.

## Gates

- A new `.nix` file is invisible to the flake until tracked: `git add -N` before eval.
- `nix flake check` is the gate (dotfiles: `--impure`). On darwin it omits `x86_64-linux`, so evaluate a NixOS host explicitly: `nix eval --raw .#nixosConfigurations.<host>.config.system.build.toplevel.drvPath`.
- Run nix outside the agent sandbox: inside it nix fails on the read-only cache.
- Git hooks are hk with the shared preset `yoshintame/hk-config` (`hk.pkl`); commit messages are Conventional Commits.
