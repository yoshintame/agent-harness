# paseo-run-generator

A standalone Bun CLI that writes a local `paseo.json` for trusted projects, so
the Paseo Run menu (workspace scripts) lists the project's `package.json`
scripts and mise tasks. It is not a Paseo plugin and changes no Paseo or
daemon settings.

## Setup

```sh
cd paseo/run-generator
bun install
bun src/cli.ts --help
```

## Config

Projects must be listed in the generator config; nothing else is touched. The
default path is `$PASEO_RUN_GENERATOR_CONFIG`, else
`$XDG_CONFIG_HOME/paseo-run-generator/config.json` (`~/.config/...`), and
`--config` overrides both.

```json
{
  "projects": [
    {
      "path": "~/Development/example/web-app",
      "sources": ["package", "mise"],
      "portEnv": ["PORT"],
      "services": {
        "dev": { "portEnv": ["PORT", "VITE_PORT"] },
        "mise:api": { "portEnv": ["API_PORT"] },
        "docs": true,
        "start": false
      },
      "include": ["dev", "test*", "mise:*"],
      "exclude": ["release*"],
      "packageManager": "bun",
      "worktreeSetup": true
    }
  ]
}
```

- `path` is the main checkout, absolute or `~/`. Its linked worktrees are
  trusted with it.
- `sources` defaults to both; listing a source twice is a config error.
  `package` reads the root `package.json` and skips
  npm lifecycle scripts (`install`, `prepare`, `pre<x>`/`post<x>` of an existing
  `<x>`, …). The command is `<pm> run <name>`, with the package manager taken
  from `packageManager`, else the `packageManager` field, else the lockfile, else
  npm. `mise` runs `mise tasks ls --json` in the project and keeps visible,
  non-global tasks defined inside the project as `mise run <name>`. mise trust
  stays with mise: an untrusted or failing mise is reported and skipped.
- A script becomes a Paseo service when its name matches `servicePatterns`
  (default `dev`, `dev:*`, `start`, `serve`, `preview`, `storybook`) or
  `services` sets it to `true` or an object; `false` keeps it a plain script.
  Keys of `services`, `include`, `exclude` and `servicePatterns` match the bare
  name or `<source>:<name>`; `*` is a wildcard. In `services` an exact key
  wins, otherwise the first matching pattern in config order.
- Paseo gives every service a port in `PASEO_PORT`. `portEnv` (per project,
  overridable per script) lists the variables that receive it, so the command
  becomes `env PORT="$PASEO_PORT" bun run dev`. An empty list leaves the
  command as is.
- `provisionCommand` (top level, optional) replaces `bun <path to src/cli.ts>`
  in the generated worktree setup step.

## Commands

```sh
paseo-run-generator generate [path...]     # projects that contain the paths (default: cwd)
paseo-run-generator generate --all         # every configured project
paseo-run-generator provision <worktree>   # seed and regenerate an external worktree
paseo-run-generator projects               # list configured projects
```

`--dry-run` prints the planned file without writing anything, and `--json`
prints machine-readable results. Run through `bun src/cli.ts …` or link the
`bin` entry.

## What gets written

- `paseo.json` in the repository root. A tracked `paseo.json` is never
  modified: the project is reported as `skipped-tracked`. A symlinked or
  invalid file is refused and left as is.
- `/paseo.json` in the repository's `info/exclude` (shared by all worktrees),
  unless git already ignores the file.
- The generator records what it wrote under the top-level key
  `paseoRunGenerator` in `paseo.json`. On the next run:
  - entries without a record (manual entries) and unknown keys stay as they
    are;
  - a generated entry edited by hand is kept and no longer generated;
  - a generated entry deleted by hand stays deleted (remove its key from
    `paseoRunGenerator.detached` to get it back);
  - a script that disappeared from its source is removed;
  - entries of a source that failed to read are kept.
- Name conflicts are resolved the same way whatever the input order. A name
  that exists in both sources becomes `package:<name>` and `mise:<name>`. A
  name taken by a manual entry moves to `<source>:<name>`, then
  `<source>:<name>-2`, and so on. A generated service is also never given a
  name whose Paseo env name (`PASEO_SERVICE_<NAME>_PORT`) clashes with another
  service. A name already assigned to a script keeps it on later runs. Manual
  services that already clash are reported as warnings.

## Worktrees

- Worktrees created by Paseo: Paseo copies the source checkout's untracked
  `paseo.json` into a new worktree and runs its `worktree.setup`. With
  `worktreeSetup` on (the default), the generator appends a step to it:
  `bun <cli> provision --config <config> "$PASEO_WORKTREE_PATH"`. That step
  regenerates the file from the worktree's own branch. Manual setup commands
  are kept, and a step removed by hand is not added back.
- Worktrees created outside Paseo, such as worktrunk, need an explicit command:

  ```sh
  wt switch --create feature -x bun -- /path/to/paseo/run-generator/src/cli.ts provision '{{ worktree_path }}'
  # or later, from anywhere:
  bun /path/to/paseo/run-generator/src/cli.ts provision ../repo.feature
  ```

  When the worktree has no `paseo.json`, `provision` starts from the main
  checkout's untracked one: manual entries, manual setup steps, hand edits and
  hand deletions carry over. That file gets the same checks as the target (no
  symlink, valid JSON object), and the result is written once, atomically, so
  a failure leaves the worktree without a file and the next run starts over.
  `--dry-run` prints that same plan. An existing worktree file is merged, not
  replaced.

## Tests

```sh
bun run typecheck
bun run test       # unit tests: plan, sources, CLI with real git, mise and wt in a temp HOME
bun run test:e2e   # isolated Paseo daemon + system Chrome (Playwright)
```

The e2e suite starts `paseo daemon run` with a temporary HOME, `PASEO_HOME`,
`CLAUDE_CONFIG_DIR`, `CODEX_HOME` and a random loopback `PASEO_LISTEN`, and
serves the web UI from the installed app (`PASEO_APP_DIST` overrides the
path). It then:

- generates `paseo.json` for a fixture repository;
- starts the mise service from the Run menu and the package service with
  `paseo script start`;
- checks each one over HTTP on the port Paseo allocated and stops it;
- creates a Paseo worktree and checks that the setup step provisioned it.
- forces a readiness failure and checks that the daemon's whole process tree
  is stopped.

It needs `paseo`, `mise`, `wt`, `git` and Google Chrome on the machine. Inside
a restrictive command sandbox the daemon can fail at startup (`uv_uptime …
EPERM`). Set `PASEO_RUN_GENERATOR_E2E_KEEP=1` to keep the temp directory.
