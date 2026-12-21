import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const prefix = join(import.meta.dir, '../claude/hooks/heavy-shell-prefix.sh')
const lib = join(import.meta.dir, '../claude/hooks/lib/heavy.bash')

const shells = [...new Set(['/bin/bash', '/run/current-system/sw/bin/bash', Bun.which('bash')].filter((sh): sh is string => !!sh && existsSync(sh)))]
const realBash = Bun.which('bash')!

let tmp: string
let bin: string
let spaced: string
let tools: string
let fake: string
let captured: string
let log: string
let dir: string
let cwdFile: string

function script(path: string, body: string) {
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

const heavyBody = (logPath: string) =>
  `#!/bin/sh\nprintf '%s %s %s %s\\n' "$2" "$4" "$5" "$7" >> "${logPath}"\nshift 8\nexec "$@"\n`

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'heavy-prefix-test-'))
  bin = join(tmp, 'bin')
  spaced = join(tmp, 'bin dir')
  tools = join(tmp, 'tools')
  fake = join(tmp, 'fake')
  captured = join(tmp, 'captured')
  log = join(tmp, 'heavy.log')
  dir = join(tmp, 'heavy')
  cwdFile = join(tmp, 'claude-ab12-cwd')
  for (const d of [bin, spaced, tools, fake, join(tmp, 'src')]) mkdirSync(d)
  script(join(bin, 'heavy'), heavyBody(log))
  script(join(spaced, 'heavy'), heavyBody(log))
  script(join(fake, 'bash'), `#!/bin/sh\nprintf '%s' "$2" > "${captured}"\n`)
  for (const name of ['bun', 'bunx']) {
    script(
      join(tools, name),
      `#!/bin/sh\nprintf '${name}'; for a in "$@"; do printf ' [%s]' "$a"; done; printf ' cwd=%s\\n' "$(basename "$PWD")"\n[ -t 0 ] || cat\n`,
    )
  }
})

afterAll(() => {
  rmSync(tmp, { force: true, recursive: true })
})

const prelude =
  "source '/nonexistent/snapshot-bash.sh' 2>/dev/null || true && { shopt -u extglob || setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_EQUALS; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true"

function quote(cmd: string) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(cmd) ? cmd : `'${cmd.replaceAll("'", `'"'"'`)}'`
}

function envelope(cmd: string) {
  const heredoc = /<<-?\s*(?:(['"]?)(\w+)\1|\\(\w+))/.test(cmd)
  return `${prelude} && eval ${quote(cmd)}${heredoc ? '' : ' < /dev/null'} && pwd -P >| ${cwdFile}`
}

type Run = { shell?: string; path?: string; heavyDir?: string | null; prefixPath?: string; stdin?: string }

function runPrefix(arg: string, { shell = shells[0]!, path = `${bin}:/usr/bin:/bin`, heavyDir = dir, prefixPath = prefix }: Run = {}) {
  rmSync(captured, { force: true })
  const env: Record<string, string> = { PATH: path, HOME: tmp, CLAUDE_CODE_SHELL: join(fake, 'bash') }
  if (heavyDir !== null) env.HEAVY_DIR = heavyDir
  const result = Bun.spawnSync([shell, prefixPath, arg], { cwd: tmp, env })
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
  return readFileSync(captured, 'utf8')
}

function rewrite(cmd: string, opts: Run = {}) {
  const env = envelope(cmd)
  const out = runPrefix(env, opts)
  if (out === env) return null
  const head = `${prelude} && eval '`
  expect(out.startsWith(head)).toBe(true)
  const tail = out.endsWith(` < /dev/null && pwd -P >| ${cwdFile}`)
    ? `' < /dev/null && pwd -P >| ${cwdFile}`
    : `' && pwd -P >| ${cwdFile}`
  expect(out.endsWith(tail)).toBe(true)
  const inner = out.slice(head.length, out.length - tail.length)
  expect(inner.replaceAll(`'"'"'`, '').includes("'")).toBe(false)
  return inner.replaceAll(`'"'"'`, "'").replaceAll(`${bin}/heavy`, 'heavy').replaceAll(dir, 'D')
}

const C = (cmd: string) => `heavy --pool checks --slots 2 --no-skip-ci --dir D -- ${cmd}`
const F = (cmd: string) => `heavy --pool full --slots 1 --no-skip-ci --dir D -- ${cmd}`

const wrapped: [string, string][] = [
  ['bun run test', F('bun run test')],
  ['bun run test:storybook', F('bun run test:storybook')],
  ['bun run test src/a.test.ts', C('bun run test src/a.test.ts')],
  ['bun run test -- -t "adds rows"', C('bun run test -- -t "adds rows"')],
  ['bunx vitest run', F('bunx vitest run')],
  ['vitest --project node', F('vitest --project node')],
  ['bunx vitest run --project node --reporter dot', F('bunx vitest run --project node --reporter dot')],
  ['bunx vitest run src/x.test.ts', C('bunx vitest run src/x.test.ts')],
  ['bunx vitest run "src/**/*.spec.ts"', C('bunx vitest run "src/**/*.spec.ts"')],
  ['bunx vitest run -t "user can log in"', C('bunx vitest run -t "user can log in"')],
  ['bunx vitest related src/a.ts', C('bunx vitest related src/a.ts')],
  ['bunx vitest related --run src/a.ts', C('bunx vitest related --run src/a.ts')],
  ['bunx vitest run --changed main', C('bunx vitest run --changed main')],
  ['./node_modules/.bin/vitest run src', C('./node_modules/.bin/vitest run src')],
  ['./node_modules/.bin/vitest run lib', F('./node_modules/.bin/vitest run lib')],
  ['vitest run --coverage.reportsDirectory ./coverage', F('vitest run --coverage.reportsDirectory ./coverage')],
  ['vitest run --unknown-flag src', F('vitest run --unknown-flag src')],
  ['vitest run --unknown-flag src/a.test.ts', C('vitest run --unknown-flag src/a.test.ts')],
  ['pnpm exec vitest run', F('pnpm exec vitest run')],
  ['bunx tsc --noEmit', C('bunx tsc --noEmit')],
  ['bun run typecheck', C('bun run typecheck')],
  ['tsc -p tsconfig.json', C('tsc -p tsconfig.json')],
  ['tsc>out.log', C('tsc>out.log')],
  ['tsc --noEmit 2>err.log>out.log', C('tsc --noEmit 2>err.log>out.log')],
  ['oxlint src', C('oxlint src')],
  ['bun run lint', C('bun run lint')],
  ['bun run build', C('bun run build')],
  ['bunx vite build', C('bunx vite build')],
  ['bun run build-storybook', F('bun run build-storybook')],
  ['bunx storybook build', F('bunx storybook build')],
  ['hk check --all', C('hk check --all')],
  ['hk run pre-commit', C('hk run pre-commit')],
  ['pytest', F('pytest')],
  ['uv run pytest -q', F('uv run pytest -q')],
  ['uv run pytest tests/test_a.py::test_b', C('uv run pytest tests/test_a.py::test_b')],
  ['python -m pytest -k slow', C('python -m pytest -k slow')],
  ['pytest -v tests', C('pytest -v tests')],
  ["pytest --log-format '%(message)s'", F("pytest --log-format '%(message)s'")],
  ['pytest --some-plugin-opt value', F('pytest --some-plugin-opt value')],
  ['pnpm test', F('pnpm test')],
  ['pnpm --filter app run typecheck', C('pnpm --filter app run typecheck')],
  ['FORCE_NPM=1 npm run test', `FORCE_NPM=1 ${F('npm run test')}`],
  ['CI=1 bunx vitest run', `CI=1 ${F('bunx vitest run')}`],
  ['FOO=1 time bun run lint', `FOO=1 time ${C('bun run lint')}`],
  ['timeout 600 bun run test', F('timeout 600 bun run test')],
  ['cd app && bun run test', `cd app && ${F('bun run test')}`],
  ['bun run test 2>&1 | tail -50', `${F('bun run test 2>&1')} | tail -50`],
  ['bun run test > /tmp/out.log 2>&1', F('bun run test > /tmp/out.log 2>&1')],
  [
    'cd app && bun run typecheck && bun run test; echo done',
    `cd app && ${C('bun run typecheck')} && ${F('bun run test')}; echo done`,
  ],
  ['(cd app && bunx tsc --noEmit)', `(cd app && ${C('bunx tsc --noEmit')})`],
  ['for f in a b; do bunx vitest run $f; done', `for f in a b; do ${F('bunx vitest run $f')}; done`],
  ['if bun run lint; then echo ok; fi', `if ${C('bun run lint')}; then echo ok; fi`],
  ['bun run lint \\\n  --quiet', C('bun run lint \\\n  --quiet')],
  ['cd app &&\\\n  bun run test', `cd app &&\\\n  ${F('bun run test')}`],
  ['cd app &&\\\n\\\n  bun run test', `cd app &&\\\n\\\n  ${F('bun run test')}`],
  ['echo a |\\\n tsc', `echo a |\\\n ${C('tsc')}`],
  ['echo a;\\\n\tbun run lint', `echo a;\\\n\t${C('bun run lint')}`],
  ['bun run lint\\\n --quiet', C('bun run lint\\\n --quiet')],
  ['bun run lint # note', C('bun run lint # note')],
  ['echo a;# bun run test\nbun run lint', `echo a;# bun run test\n${C('bun run lint')}`],
  ['# bun run test\nbun run lint', `# bun run test\n${C('bun run lint')}`],
  ['echo a\\ # x; bun run lint', `echo a\\ # x; ${C('bun run lint')}`],
  ["printf 'see chrome-devtools docs' && bun run test", `printf 'see chrome-devtools docs' && ${F('bun run test')}`],
  ['chrome-devtools list_pages && bun run lint', `chrome-devtools list_pages && ${C('bun run lint')}`],
  ["cat <<'EOF'\nbun run test\nEOF\nbun run lint", `cat <<'EOF'\nbun run test\nEOF\n${C('bun run lint')}`],
  ["cat <<'EOF'\nx\\\nEOF\nbun run lint", `cat <<'EOF'\nx\\\nEOF\n${C('bun run lint')}`],
  ['cat <<EOF\nx\\\\\nEOF\nbun run lint', `cat <<EOF\nx\\\\\nEOF\n${C('bun run lint')}`],
  ["printf '%s' '${HOME}' && bun run lint", `printf '%s' '\${HOME}' && ${C('bun run lint')}`],
  ['echo \\${HOME} "\\${HOME}" && bun run lint', `echo \\\${HOME} "\\\${HOME}" && ${C('bun run lint')}`],
  ['[[ -f package.json ]] && bun run lint', `[[ -f package.json ]] && ${C('bun run lint')}`],
  ['if [[ -n $CI || -f x ]]; then bun run lint; fi', `if [[ -n $CI || -f x ]]; then ${C('bun run lint')}; fi`],
  ['echo $(bun run lint)', `echo $(${C('bun run lint')})`],
  ['diff <(tsc) out.txt', `diff <(${C('tsc')}) out.txt`],
  ['nix build', F('nix build')],
  ['nix build .#mise -L', F('nix build .#mise -L')],
  ["nix --extra-experimental-features 'nix-command flakes' build .#x", F("nix --extra-experimental-features 'nix-command flakes' build .#x")],
  ['nix flake check', F('nix flake check')],
  ['nix-build -A hello', F('nix-build -A hello')],
  ['darwin-rebuild build --flake .', F('darwin-rebuild build --flake .')],
  ['darwin-rebuild switch --flake ~/.dotfiles', F('darwin-rebuild switch --flake ~/.dotfiles')],
  ['darwin-rebuild --flake . check', F('darwin-rebuild --flake . check')],
  ['sudo darwin-rebuild switch --flake .', F('sudo darwin-rebuild switch --flake .')],
  ['sudo -H -u root darwin-rebuild switch', F('sudo -H -u root darwin-rebuild switch')],
  ['cd ~/.dotfiles && sudo darwin-rebuild switch', `cd ~/.dotfiles && ${F('sudo darwin-rebuild switch')}`],
  ['timeout 3600 sudo nix build', F('timeout 3600 sudo nix build')],
  ['cargo build --release -j12', F('cargo build --release -j12')],
  ['cargo test -p core', F('cargo test -p core')],
  ['cargo check --all-targets', F('cargo check --all-targets')],
  ['cargo clippy -- -D warnings', F('cargo clippy -- -D warnings')],
  ['cargo +nightly build', F('cargo +nightly build')],
  ['cargo -C crates/x t', F('cargo -C crates/x t')],
  ['RUSTFLAGS=-Dwarnings cargo b', `RUSTFLAGS=-Dwarnings ${F('cargo b')}`],
  ['docker run img bun run test', F('docker run img bun run test')],
  ['docker run --rm -it -v "$PWD:/app" -w /app node:22 bun run test', F('docker run --rm -it -v "$PWD:/app" -w /app node:22 bun run test')],
  ['docker run --rm -e CI=1 --network host img ls -d /', F('docker run --rm -e CI=1 --network host img ls -d /')],
  ['docker run --detach=false img', F('docker run --detach=false img')],
  ['docker run -d=false img', F('docker run -d=false img')],
  ['docker run -it -d=false img', F('docker run -it -d=false img')],
  ['docker run -id=false img', F('docker run -id=false img')],
  ['docker run -d=0 img', F('docker run -d=0 img')],
  ['docker run --detach=0 img', F('docker run --detach=0 img')],
  ['docker compose run -d=false web', F('docker compose run -d=false web')],
  ['docker run --detach=1 --detach=false img', F('docker run --detach=1 --detach=false img')],
  ['docker run -d --detach=false img', F('docker run -d --detach=false img')],
  ['docker run -itd -d=false img', F('docker run -itd -d=false img')],
  ['docker compose run -d --detach=false web', F('docker compose run -d --detach=false web')],
  ['docker container run --rm img', F('docker container run --rm img')],
  ['docker --context orbstack run img', F('docker --context orbstack run img')],
  ['docker compose run --rm tests', F('docker compose run --rm tests')],
  ['docker compose -f ci.yml run -T tests pytest', F('docker compose -f ci.yml run -T tests pytest')],
  ['docker-compose run tests', F('docker-compose run tests')],
  ['docker build -t app .', F('docker build -t app .')],
  ['docker buildx build --platform linux/amd64 .', F('docker buildx build --platform linux/amd64 .')],
  ['docker image build .', F('docker image build .')],
  ['docker compose build', F('docker compose build')],
  ['docker-compose -p ci build api', F('docker-compose -p ci build api')],
  ['nix --option max-jobs 2 build .#x', F('nix --option max-jobs 2 build .#x')],
  ['nix --option sandbox false flake check', F('nix --option sandbox false flake check')],
  ['darwin-rebuild --option cores 4 switch --flake .', F('darwin-rebuild --option cores 4 switch --flake .')],
  ['darwin-rebuild --override-input nixpkgs ../nixpkgs build --flake .', F('darwin-rebuild --override-input nixpkgs ../nixpkgs build --flake .')],
  ['darwin-rebuild --log-format raw build', F('darwin-rebuild --log-format raw build')],
  ['darwin-rebuild --substituters https://cache.nixos.org switch --flake .', F('darwin-rebuild --substituters https://cache.nixos.org switch --flake .')],
  ['darwin-rebuild --switch-generation 42 check', F('darwin-rebuild --switch-generation 42 check')],
  ['darwin-rebuild -G 42 build', F('darwin-rebuild -G 42 build')],
  ['cargo test -- --help', F('cargo test -- --help')],
  ['cargo test -p core -- --version', F('cargo test -p core -- --version')],
  ['nix build .#x -- --help', F('nix build .#x -- --help')],
  ['/usr/bin/sudo -n darwin-rebuild switch', F('/usr/bin/sudo -n darwin-rebuild switch')],
  ['cd ~/.dotfiles && /usr/bin/sudo darwin-rebuild switch', `cd ~/.dotfiles && ${F('/usr/bin/sudo darwin-rebuild switch')}`],
  ['docker run -p 8080:80 nginx', F('docker run -p 8080:80 nginx')],
  ['docker run -it --rm -e A=1 img', F('docker run -it --rm -e A=1 img')],
  ['docker run -e d img', F('docker run -e d img')],
  ['docker run -ed img', F('docker run -ed img')],
  ['docker run img -d', F('docker run img -d')],
  ['docker run --rm img sh -c "sleep 1 && ls -d /"', F('docker run --rm img sh -c "sleep 1 && ls -d /"')],
  ['docker run --unknown-opt value -d img', F('docker run --unknown-opt value -d img')],
  ['docker compose run -e A=1 web', F('docker compose run -e A=1 web')],
  ['docker compose run -p 80:80 web', F('docker compose run -p 80:80 web')],
  ['docker compose run web -d', F('docker compose run web -d')],
  ['pnpm t', F('pnpm t')],
  ['pnpm t src/a.test.ts', C('pnpm t src/a.test.ts')],
  ['npm t', F('npm t')],
  ['npm tst', F('npm tst')],
  ['bun test', F('bun test')],
  ['bun --cwd app test', F('bun --cwd app test')],
  ['bun test --coverage', F('bun test --coverage')],
  ['bun test --timeout 5000', F('bun test --timeout 5000')],
  ['bun test --bail 3', F('bun test --bail 3')],
  ['bun test src/a.test.ts', C('bun test src/a.test.ts')],
  ['bun test auth', C('bun test auth')],
  ['bun test --timeout 5000 auth', C('bun test --timeout 5000 auth')],
  ['bun test -t "adds rows"', C('bun test -t "adds rows"')],
  ['bun test --test-name-pattern=rows', C('bun test --test-name-pattern=rows')],
  ['bun test --bail src/a.test.ts', C('bun test --bail src/a.test.ts')],
]

const passthrough = [
  'git log --grep vitest',
  'cat vitest.config.ts',
  'rg tsc',
  'echo bun run test',
  'npm view vitest',
  'bun add -d vitest',
  'grep oxlint package.json',
  'git commit -m "bun run test"',
  "echo 'bun run test; tsc'",
  'bun test --watch',
  'bun test --help',
  'bun test -h',
  'bun test --version',
  'bun build ./index.ts',
  'bun run dev',
  'bun run test:e2e',
  'bun run test:watch',
  'bunx vitest --watch',
  'bunx vitest watch',
  'tsc --version',
  'tsc -w',
  'vite',
  'pnpm install',
  'storybook dev',
  'heavy --pool checks --slots 2 -- bun run test',
  '/nix/profile/bin/heavy --pool full --slots 1 -- bunx vitest run',
  'HEAVY_HELD=full bun run test',
  'echo "unterminated && bun run test',
  'cat <<EOF\nno terminator && bun run test',
  'ls # bun run test',
  'nix --version',
  'nix build --help',
  'nix build --dry-run',
  'nix develop --command bun run dev',
  'nix flake update',
  'nix flake check --no-build',
  'nix eval .#x',
  'nix-build --version',
  'darwin-rebuild --help',
  'darwin-rebuild switch --help',
  'darwin-rebuild --list-generations',
  'darwin-rebuild --log-format build',
  'darwin-rebuild --substituters switch',
  'darwin-rebuild --switch-generation build',
  'darwin-rebuild -G check',
  'sudo -v',
  'sudo -l',
  'cargo --version',
  'cargo -V',
  'cargo run',
  'cargo fmt',
  'cargo build --help',
  'cargo help build',
  'cargo install ripgrep',
  'docker ps',
  'docker --version',
  'docker run --help',
  'docker run -d img',
  'docker run -dit --name db postgres',
  'docker run --detach img',
  'docker run -d=true img',
  'docker run --detach=true img',
  'docker run -id=true img',
  'docker run -it -d=1 img',
  'docker run --detach=1 img',
  'docker compose run -d=true web',
  'docker run -d=false -d img',
  'docker run --detach=false -itd img',
  'docker compose run --detach=false -d web',
  'docker run -de A=1 img',
  'docker run -p 5432:5432 -d postgres',
  'docker compose up',
  'docker compose up -d',
  'docker compose exec app bun run test',
  'docker compose logs -f',
  'docker compose ps',
  'docker compose run -d worker',
  'docker compose run -p 80:80 -d web',
  'docker compose run --env-from-file x.env -d web',
  'docker compose run -dT worker',
  'docker run -dp 8080:80 nginx',
  'docker run -itd img',
  'docker run --dns-search example.org -d alpine',
  'docker run -e A=1 --name db -p 5432:5432 -d postgres',
  'docker run -v /a:/b -w /b --detach img',
  'docker run --rm',
  'cargo test --help',
  'cargo test -p core --help',
  'darwin-rebuild --option cores 4 switch --help',
  'docker-compose up',
  'docker build --help',
  'docker exec ctr bun run test',
  'docker logs ctr',
  'ssh host bun run test',
  'tools=(vitest tsc); echo "${tools[@]}"',
  'tools+=(tsc) && bun run lint',
  'declare -a x=(bun run test)',
  'case "$t" in (vitest) echo v ;; tsc) echo t ;; esac',
  'case $t in\nvitest) bun run test ;;\nesac',
  `cat <<E"OF"\nbun run test\nEOF\nbun run lint\nE"OF"`,
  `cat <<"E"OF\nbun run test\nEOF\nbun run lint\nEOF`,
  'cat <<\\EOF\nbun run test\nEOF',
  "cat <<'E'OF\nbun run test\nEOF",
  '(( tsc = 1 )) && echo $tsc',
  'tsc() { echo fake; }; tsc',
  'echo $((1 + 2)) && bun run lint',
  "echo $'tsc'; bun run lint",
  'echo "$(date)" && bun run test',
  'echo "`date`" && bun run test',
  'echo "${x:-"a"}" && bun run test',
  'echo "${x//\\;/ }" && bun run test',
  'echo ${x//;/ } && bun run test',
  'echo ${x:-$(tsc)}',
  'CMD=${CMD:-npx vitest run} ./run.sh',
  'CMD=${CMD:-bunx tsc --noEmit}',
  'echo $\\\n{x:-; bun run test }',
  'echo $\\\n\\\n{x:-; bun run test }',
  'echo "$\\\n{x:-"; bun run test; "}"',
  'echo "$\\\n(echo "; bun run test; echo ")"',
  "echo $\\\n'a\\' ; bun run test # '",
  'cat <\\\n<EOF\nbun run test\nEOF',
  '(\\\n(tsc = 1)) && echo $tsc',
  'echo $\\\n((tsc + 1)) && bun run lint',
  'bun ru\\\nn test',
  'cd app &&\\\nbun run test',
  'cd app &&\\\n\\\nbun run test',
  'echo a |\\\ntsc',
  'FOO=a\\ \\\nbun run lint',
  'FOO=a\\\t\\\nbun run lint',
  "echo x\\ \\\n#'\nbun run test\necho \\'",
  "echo x\\ #'\nbun run test\necho \\'",
  "echo a\\;#'\nbun run test\necho \\'",
  "echo a\\|#'\nbun run test\necho \\'",
  "echo a\\(#'\nbun run test\necho \\'",
  "echo a\\\t#'\nbun run test\necho \\'",
  'cat > run.sh <<EOF\nx\\\nEOF\nbun run test\nEOF',
  'cat > run.sh <<-EOF\n\tx\\\\\\\n\tEOF\nbun run test\nEOF',
  'cd "${HOME}/app" && bun run lint',
  'echo ${HOME:-/tmp} && bun run lint',
  '[[ $t =~ ^(tsc|eslint)$ ]] && echo yes',
  '[[ $t =~ tsc ]] && bun run lint',
  '[[ -n $t && tsc == $t ]] && echo yes',
  '[[ ( -n $t ) && tsc == $t ]] && echo yes',
  '[[ -n $t && bun run lint',
  'ls @(tsc|eslint).log',
  'ls !(tsc) && bun run lint',
  'ls +(tsc) && bun run lint',
  'ls *(tsc) && bun run lint',
  'ls ?(tsc) && bun run lint',
  'ls (tsc|vitest) && bun run lint',
  'ls *.ts(N) && bun run lint',
]

const commitBody = [
  'docs: test plan',
  '',
  'Verified with "bun run typecheck && bun run lint && bun run test".',
  "It's fine; don't skip `bun run test | tail -5` or (tsc --noEmit).",
  "- quote: \"bun run lint\"; it's 'done' && tsc",
].join('\n')

const claudeCodeMessages = [
  `git commit -m "$(cat <<'EOF'\n${commitBody}\nEOF\n)"`,
  `git add a.ts && git commit -m "$(cat <<'EOF'\n${commitBody}\nEOF\n)" && git log -1 | cat`,
  `gh pr create --title "test: plan" --body "$(cat <<'EOF'\n## Test plan\n- [x] "bun run test" passes; it's green\n- \`bunx tsc --noEmit\` | cat && bun run lint\nEOF\n)"`,
  `ssh host "$(cat <<'EOF'\ncd app && bun run test; echo "it's done" | tail\nEOF\n)"`,
  `git commit -m "fix: run \`bun run lint\` && \"bun run test\"; it's ok | done"`,
  `git commit -m "$(printf 'fix: %s' "bun run lint && tsc")"`,
  `git commit -F - <<'EOF'\n${commitBody}\nEOF`,
]

test.each(claudeCodeMessages)('passes a commit or PR message through byte-identical: %j', (command) => {
  const env = envelope(command)
  expect(runPrefix(env)).toBe(env)
})

const shellName = (sh: string) => (sh === '/bin/bash' ? 'system bash' : sh)

describe.each(shells.map((sh) => [shellName(sh), sh] as const))('with %s', (_, shell) => {
  test.each(wrapped)('wraps %j', (command, expected) => {
    expect(rewrite(command, { shell })).toBe(expected)
  })

  test.each(passthrough)('passes %j through unchanged', (command) => {
    expect(rewrite(command, { shell })).toBeNull()
  })
})

describe('fails safe and leaves the command alone', () => {
  test('when heavy is not on PATH', () => {
    expect(rewrite('bun run test', { path: '/usr/bin:/bin' })).toBeNull()
  })

  test('when the heavy directory is a symlink', () => {
    const target = join(tmp, 'elsewhere')
    const link = join(tmp, 'linked')
    mkdirSync(target, { recursive: true, mode: 0o700 })
    symlinkSync(target, link)
    expect(rewrite('bun run test', { heavyDir: link })).toBeNull()
  })

  test('when the heavy directory is relative', () => {
    expect(rewrite('bun run test', { heavyDir: 'heavy' })).toBeNull()
  })

  test('when the parent of the heavy directory is writable by others', () => {
    const parent = join(tmp, 'shared')
    mkdirSync(parent)
    chmodSync(parent, 0o777)
    expect(rewrite('bun run test', { heavyDir: join(parent, 'heavy') })).toBeNull()
    expect(existsSync(join(parent, 'heavy'))).toBe(false)
  })

  test('when the parent of the heavy directory is missing', () => {
    expect(rewrite('bun run test', { heavyDir: join(tmp, 'missing', 'heavy') })).toBeNull()
  })

  test('when its library is missing', () => {
    const lone = join(tmp, 'lone')
    mkdirSync(lone)
    copyFileSync(prefix, join(lone, 'heavy-shell-prefix.sh'))
    chmodSync(join(lone, 'heavy-shell-prefix.sh'), 0o755)
    expect(rewrite('bun run test', { prefixPath: join(lone, 'heavy-shell-prefix.sh') })).toBeNull()
  })

  test.each([
    `${prelude} && eval 'bun run test'x < /dev/null && pwd -P >| ${cwdFile}`,
    `${prelude} && eval 'bun run 'test' < /dev/null && pwd -P >| ${cwdFile}`,
    `${prelude} && eval "bun run test" < /dev/null && pwd -P >| ${cwdFile}`,
    `${prelude} && eval 'bun run test' < /dev/null && pwd -P >| /tmp/other-file`,
    `${prelude} && eval 'bun run test' < /dev/null && pwd -P >| '${cwdFile}'`,
    `eval 'bun run test' < /dev/null && pwd -P >| ${cwdFile}`,
  ])('when the envelope is not the one Claude Code builds: %j', (env) => {
    expect(runPrefix(env)).toBe(env)
  })
})

test('creates a missing heavy directory with mode 0700 and tightens an existing one', () => {
  const fresh = join(tmp, 'fresh')
  expect(rewrite('bun run lint', { heavyDir: fresh })).toBe(C('bun run lint').replace('D', fresh))
  expect(lstatSync(fresh).isDirectory()).toBe(true)
  expect(statSync(fresh).mode & 0o777).toBe(0o700)
  const loose = join(tmp, 'loose')
  mkdirSync(loose)
  chmodSync(loose, 0o755)
  expect(rewrite('bun run lint', { heavyDir: loose })).toBe(C('bun run lint').replace('D', loose))
  expect(statSync(loose).mode & 0o777).toBe(0o700)
})

describe('when a concurrent call creates the heavy directory first', () => {
  const racePath = (name: string, body: string) => {
    const raceBin = join(tmp, name)
    mkdirSync(raceBin)
    script(join(raceBin, 'mkdir'), body)
    return `${raceBin}:${bin}:/usr/bin:/bin`
  }

  test('still wraps when mkdir fails because the directory now exists', () => {
    const raced = join(tmp, 'raced')
    const path = racePath('race-exists', '#!/bin/sh\n/bin/mkdir "$@" || exit 2\necho "mkdir: File exists" >&2\nexit 1\n')
    expect(rewrite('bun run lint', { heavyDir: raced, path })).toBe(C('bun run lint').replace('D', raced))
    expect(statSync(raced).mode & 0o777).toBe(0o700)
  })

  test('tightens a directory that won the race with a loose mode', () => {
    const raced = join(tmp, 'raced-loose')
    const path = racePath('race-loose', '#!/bin/sh\nfor a; do last=$a; done\n/bin/mkdir "$last" && chmod 755 "$last"\nexit 1\n')
    expect(rewrite('bun run lint', { heavyDir: raced, path })).toBe(C('bun run lint').replace('D', raced))
    expect(statSync(raced).mode & 0o777).toBe(0o700)
  })

  test('leaves the command alone when a symlink won the race', () => {
    const raced = join(tmp, 'raced-link')
    const target = join(tmp, 'raced-target')
    mkdirSync(target, { mode: 0o700 })
    const path = racePath('race-link', `#!/bin/sh\nfor a; do last=$a; done\nln -s '${target}' "$last"\nexit 1\n`)
    expect(rewrite('bun run lint', { heavyDir: raced, path })).toBeNull()
    expect(lstatSync(raced).isSymbolicLink()).toBe(true)
  })
})

describe('the shared prefilter', () => {
  const prefilter = join(import.meta.dir, '../claude/hooks/lib/heavy-prefilter.bash')
  const check = (cmd: string) =>
    Bun.spawnSync(['/bin/bash', '-c', '. "$1" && heavy_prefilter "$2"', 'bash', prefilter, cmd]).exitCode === 0

  test('lets through every wrapped command', () => {
    expect(wrapped.map(([cmd]) => cmd).filter((cmd) => !check(cmd))).toEqual([])
  })

  test.each(['pnpm t', 'npm t -- -x', 'npm tst', 'cd a && pnpm t', 'bun test', 'cargo b', 'docker compose run web'])('lets %j through', (cmd) => {
    expect(check(cmd)).toBe(true)
  })

  test.each(['git status', 'ls -la', 'echo hi', 'cat a.txt', 'git commit -m x', 'mkdir -p out/t/x', 'rm t.json'])('stops %j', (cmd) => {
    expect(check(cmd)).toBe(false)
  })
})

test('quotes a heavy path that holds a space', () => {
  const out = rewrite('bun run lint', { path: `${spaced}:/usr/bin:/bin` })
  expect(out).toBe(`${spaced.replaceAll(' ', '\\ ')}/heavy --pool checks --slots 2 --no-skip-ci --dir D -- bun run lint`)
})

describe('runs commands that are not Bash tool calls through /bin/sh unchanged', () => {
  const run = (arg: string, stdin?: string) => {
    const result = Bun.spawnSync([prefix, arg], {
      cwd: tmp,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, HEAVY_DIR: dir, CLAUDE_CODE_SHELL: join(fake, 'bash') },
      stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
    })
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
  }

  test('a hook command keeps its stdin, output and exit status', () => {
    expect(run('cat; echo "home=$HOME" >&2; exit 7', '{"tool_name":"Bash"}')).toEqual({
      code: 7,
      out: '{"tool_name":"Bash"}',
      err: `home=${tmp}\n`,
    })
  })

  test('a stdio MCP server command keeps its arguments', () => {
    expect(run(`printf '%s|' 'a b' "c'd" '$HOME'`).out).toBe(`a b|c'd|$HOME|`)
  })

  test('a heavy command that is not a Bash tool call is not wrapped', () => {
    writeFileSync(log, '')
    expect(run(`PATH=${tools}:$PATH bun run test`).out).toBe(`bun [run] [test] cwd=${tmp.split('/').pop()}\n`)
    expect(readFileSync(log, 'utf8')).toBe('')
  })
})

describe('picks the shell Claude Code picks when neither CLAUDE_CODE_SHELL nor SHELL is bash or zsh', () => {
  const run = (shellVar: string, path: string) => {
    const pick = join(tmp, 'pick')
    mkdirSync(pick, { recursive: true })
    for (const name of ['bash', 'zsh']) script(join(pick, name), `#!/bin/sh\nprintf '${name}' > "${captured}"\n`)
    rmSync(captured, { force: true })
    const result = Bun.spawnSync([prefix, envelope('echo hi')], {
      cwd: tmp,
      env: { PATH: path.replace('PICK', pick), HOME: tmp, SHELL: shellVar },
    })
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    return existsSync(captured) ? readFileSync(captured, 'utf8') : result.stdout.toString()
  }

  test('zsh from PATH first', () => {
    expect(run('/opt/fish/bin/fish', 'PICK:/usr/bin:/bin')).toBe('zsh')
  })

  test('bash from PATH first when SHELL names bash', () => {
    expect(run('/nonexistent/bash', 'PICK:/usr/bin:/bin')).toBe('bash')
  })

  test.skipIf(!existsSync('/bin/zsh') || existsSync('/usr/bin/zsh'))('/bin/zsh when PATH has no zsh', () => {
    const result = Bun.spawnSync([prefix, envelope('printf %s "$ZSH_NAME"')], {
      cwd: tmp,
      env: { PATH: `${bin}:/usr/bin`, HOME: tmp, SHELL: '/opt/fish/bin/fish' },
    })
    expect(result.stdout.toString()).toBe('zsh')
  })
})

describe('looks a shell up on PATH only when CLAUDE_CODE_SHELL and SHELL do not qualify', () => {
  const trace = (vars: Record<string, string>) => {
    const result = Bun.spawnSync([shells[0]!, '-x', prefix, envelope('echo hi')], {
      cwd: tmp,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, PS4: '+ ', ...vars },
    })
    expect(result.exitCode).toBe(0)
    return result.stderr.toString().split('\n')
  }

  test('no subshell runs when CLAUDE_CODE_SHELL qualifies', () => {
    const lines = trace({ CLAUDE_CODE_SHELL: join(fake, 'bash'), SHELL: '/opt/fish/bin/fish' })
    expect(lines.filter((line) => line.startsWith('++') || line.includes('type -P'))).toEqual([])
  })

  test('no subshell runs when SHELL qualifies', () => {
    const lines = trace({ SHELL: join(fake, 'bash') })
    expect(lines.filter((line) => line.startsWith('++') || line.includes('type -P'))).toEqual([])
  })

  test('PATH is searched when neither qualifies', () => {
    const lines = trace({ SHELL: '/opt/fish/bin/fish' })
    expect(lines.some((line) => line.startsWith('++') && line.includes('type -P zsh'))).toBe(true)
  })
})

describe('runs its arguments as they are when it does not get exactly one', () => {
  const run = (argv: string[]) => {
    const result = Bun.spawnSync([prefix, ...argv], { cwd: tmp, env: { PATH: '/usr/bin:/bin', HOME: tmp } })
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
  }

  test('several arguments run as one command line without word splitting or expansion', () => {
    expect(run(['printf', '%s|', 'a b', "c'd", '$HOME', '*'])).toEqual({ code: 0, out: `a b|c'd|$HOME|*|`, err: '' })
  })

  test('no arguments do nothing', () => {
    expect(run([])).toEqual({ code: 0, out: '', err: '' })
  })
})

const roundTrip = [
  `bunx vitest run 'it'"'"'s' "two words" $HOME_X "$HOME_X-y" '$HOME_X'`,
  `cd ${'"$TMP_DIR"'}/src && bun run test -t "quote \\" and \\$ and \\\`"`,
  `X='a b' bun run lint "$X" | cat`,
  `bunx vitest run a.test.ts <<'EOF'\nliteral $HOME_X 'single' "double" \`tick\`\nEOF\necho after`,
  `bun run test <<EOF\nexpanded $HOME_X\nEOF`,
  `bunx tsc --noEmit; bun run test 'semi;colon' "pipe|char" && echo ok`,
  `bun run lint # bun run test`,
  `printf '%s\\n' \$(echo sub) && bunx tsc -p "dir with space"`,
  `cd src && bun run lint; false`,
  `bun run lint>lint.out; cat lint.out; rm lint.out`,
  `bun run lint && exit 3`,
  `CI=1 bun run test`,
  `bun run lint\n\n`,
]

test.each(roundTrip)('a wrapped Bash tool call runs exactly like the original: %j', (command) => {
  const env = envelope(command)
  const environment = { PATH: `${bin}:${tools}:/usr/bin:/bin`, HOME: tmp, HOME_X: 'home value', TMP_DIR: tmp, HEAVY_DIR: dir }
  const run = (argv: string[], stdin: string) => {
    writeFileSync(log, '')
    rmSync(cwdFile, { force: true })
    const result = Bun.spawnSync(argv, {
      cwd: tmp,
      env: { ...environment, CLAUDE_CODE_SHELL: realBash },
      stdin: Buffer.from(stdin),
    })
    return {
      code: result.exitCode,
      out: result.stdout.toString(),
      err: result.stderr.toString(),
      cwd: existsSync(cwdFile) ? readFileSync(cwdFile, 'utf8') : null,
      heavy: readFileSync(log, 'utf8'),
    }
  }
  const original = run([realBash, '-c', env], 'stdin data')
  const wrappedRun = run([realBash, '-c', `${quote(prefix)} ${quote(env)}`], 'stdin data')
  expect({ ...wrappedRun, heavy: '' }).toEqual({ ...original, heavy: '' })
  expect(original.heavy).toBe('')
  expect(wrappedRun.heavy).not.toBe('')
  expect(wrappedRun.heavy).toContain(`--no-skip-ci ${dir}`)
})

test('the library parses in system bash without errors', () => {
  const result = Bun.spawnSync(['/bin/bash', '-n', lib])
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
})
