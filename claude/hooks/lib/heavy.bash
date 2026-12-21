# shellcheck shell=bash

heavy_scan() {
  HEAVY_SEGMENTS="$(HEAVY_SCAN_CMD="$1" awk '
function emit(t) { out = out t }
function fill(ch, k,   r) { r = ""; while (k-- > 0) r = r ch; return r }
function unsafe() { print "UNSAFE"; bad = 1; exit }
function bare(p,   k, e) {
  k = p - 1
  if (k >= 1 && index("$<>", substr(out, k, 1))) return 0
  while (k >= 1 && index(" \t", substr(out, k, 1))) k--
  if (k < 1 || index("\n;&|(`", substr(out, k, 1))) return 0
  if (k == p - 1) return 1
  e = k
  while (k >= 1 && !index(" \t\n;&|()`", substr(out, k, 1))) k--
  return substr(out, k + 1, e - k) !~ /^(!|\{|do|then|else|elif|if|while|until|time)$/
}
BEGIN {
  s = ENVIRON["HEAVY_SCAN_CMD"]; n = length(s); out = ""; st = 0; nq = 0
  for (i = 1; i <= n; i++) {
    c = substr(s, i, 1)
    if (st == 1) { emit("Q"); if (c == "\047") st = 0; continue }
    if (st == 2) {
      if (c == "\\" && i < n) { emit("QQ"); i++; continue }
      if (c == "`" || (c == "$" && (index("({", substr(s, i + 1, 1)) || substr(s, i + 1, 2) == "\\\n"))) unsafe()
      emit("Q"); if (c == "\"") st = 0; continue
    }
    if (c == "\047") { if (i > 1 && substr(s, i - 1, 1) == "$") unsafe(); st = 1; emit("Q"); continue }
    if (c == "\"") { st = 2; emit("Q"); continue }
    if (c == "$" && substr(s, i + 1, 1) == "{") unsafe()
    if (c == "\\") {
      if (i == n) { emit("Q"); continue }
      if (substr(s, i + 1, 1) == "\n") {
        if (length(out) > 0 && !index(" \t\n", substr(out, length(out), 1))) {
          j = i + 2; while (substr(s, j, 2) == "\\\n") j += 2
          if (j <= n && !index(" \t\n", substr(s, j, 1))) unsafe()
        }
        emit("  "); i++; continue
      }
      emit("QQ"); i++; continue
    }
    if (c == "#" && (length(out) == 0 || index(" \t\n;&|()`", substr(out, length(out), 1)))) {
      while (i <= n && substr(s, i, 1) != "\n") { emit(" "); i++ }
      i--; continue
    }
    if (c == "<" && substr(s, i + 1, 1) == "<") {
      if (substr(s, i + 2, 1) == "<") { emit("<<<"); i += 2; continue }
      j = i + 2; emit("<<"); dash = 0; quoted = 0
      if (substr(s, j, 1) == "-") { dash = 1; emit("-"); j++ }
      while (j <= n && index(" \t", substr(s, j, 1))) { emit(substr(s, j, 1)); j++ }
      delim = ""; q = substr(s, j, 1)
      if (q == "\047" || q == "\"") {
        quoted = 1
        k = index(substr(s, j + 1), q); if (k == 0) unsafe()
        delim = substr(s, j + 1, k - 1); emit(fill("Q", k + 1)); j += k + 1
      } else {
        while (j <= n) { d = substr(s, j, 1); if (index(" \t\n;&|()<>`\047\"\\", d)) break; delim = delim d; emit("Q"); j++ }
      }
      if (delim == "") unsafe()
      if (j <= n && !index(" \t\n;&|()<>", substr(s, j, 1))) unsafe()
      nq++; hd[nq] = delim; hdash[nq] = dash; hquoted[nq] = quoted
      i = j - 1; continue
    }
    if (c == "\n" && nq > 0) {
      emit("\n"); j = i + 1
      for (h = 1; h <= nq; h++) {
        found = 0
        while (j <= n) {
          e = index(substr(s, j), "\n")
          line = e ? substr(s, j, e - 1) : substr(s, j)
          len = e ? e : length(line)
          if (!hquoted[h] && match(line, /\\+$/) && RLENGTH % 2) unsafe()
          t = line; if (hdash[h]) sub(/^\t+/, "", t)
          emit(fill(" ", len)); j += len
          if (t == hd[h]) { found = 1; break }
        }
        if (!found) unsafe()
      }
      nq = 0; i = j - 1; continue
    }
    emit(c)
  }
  if (st != 0 || nq > 0 || length(out) != n) unsafe()
  if (out ~ /=\(/ || out ~ /\(\(/ || out ~ /\([ \t\n]*\)/ || out ~ /(^|[^A-Za-z0-9_])(case|esac|coproc|select)([^A-Za-z0-9_]|$)/) unsafe()
  for (i = 1; i < n; i++) {
    if (substr(out, i, 2) != "[[" || (i > 1 && !index(" \t\n;&|(!{`", substr(out, i - 1, 1))) || !index(" \t\n", substr(out, i + 2, 1))) continue
    for (j = i + 3; j < n; j++)
      if (substr(out, j, 2) == "]]" && index(" \t\n", substr(out, j - 1, 1)) && (j + 2 > n || index(" \t\n;&|)`", substr(out, j + 2, 1)))) break
    if (j >= n) unsafe()
    inner = substr(out, i + 2, j - i - 2)
    if (inner ~ /=~/) unsafe()
    gsub(/[\n;&|()`]/, " ", inner)
    out = substr(out, 1, i + 1) inner substr(out, j)
    i = j + 1
  }
  for (i = 1; i <= n; i++) if (substr(out, i, 1) == "(" && bare(i)) unsafe()
  start = 1
  for (i = 1; i <= n + 1; i++) {
    c = i <= n ? substr(out, i, 1) : "\n"
    if (index("\n;&|()`", c)) {
      if (i > start) { seg = substr(out, start, i - start); gsub(/\t/, " ", seg); print (start - 1) ":" seg }
      start = i + 1
    }
  }
}')"
  [[ -n "$HEAVY_SEGMENTS" && "$HEAVY_SEGMENTS" != UNSAFE* ]]
}

heavy_add_word() {
  local text="${HEAVY_CMD:$1:${#2}}"
  x+=("$text")
  text="${text//\'/}"
  text="${text//\"/}"
  text="${text//\\/}"
  w+=("$2")
  o+=("$3")
  r+=("$text")
}

heavy_tokenize() {
  local base=$1 rest="$2" pos=0 tok at part i n
  local -a raw=() rat=()
  w=()
  o=()
  r=()
  x=()
  while [[ "$rest" =~ ^([[:space:]]*)([^[:space:]]+)(.*)$ ]]; do
    pos=$((pos + ${#BASH_REMATCH[1]}))
    raw+=("${BASH_REMATCH[2]}")
    rat+=("$pos")
    pos=$((pos + ${#BASH_REMATCH[2]}))
    rest="${BASH_REMATCH[3]}"
  done
  i=0
  n=${#raw[@]}
  while ((i < n)); do
    tok="${raw[i]}"
    at=${rat[i]}
    while [[ -n "$tok" ]]; do
      if [[ "$tok" =~ ^[0-9]*(\>\>|\>\||\<\<-|\<\<\<|\<\<|\<\>|\>|\<) ]]; then
        ((${#BASH_REMATCH[0]} < ${#tok})) || i=$((i + 1))
        tok=""
      elif [[ "$tok" == *[\<\>]* ]]; then
        part="${tok%%[<>]*}"
        heavy_add_word $((base + at)) "$part" "$at"
        at=$((at + ${#part}))
        tok="${tok:${#part}}"
      else
        heavy_add_word $((base + at)) "$tok" "$at"
        tok=""
      fi
    done
    i=$((i + 1))
  done
}

heavy_has_arg() {
  local from=$1 i flag
  shift
  for ((i = from; i < ${#w[@]}; i++)); do
    for flag in "$@"; do
      [[ "${w[i]}" == "$flag" ]] && return 0
    done
  done
  return 1
}

heavy_has_flag() {
  local from=$1 i flag
  shift
  for ((i = from; i < ${#w[@]}; i++)); do
    [[ "${w[i]}" != -- ]] || return 1
    for flag in "$@"; do
      [[ "${w[i]}" == "$flag" ]] && return 0
    done
  done
  return 1
}

heavy_test_path() {
  local a=$1
  [[ "$a" == *::* || "$a" == *[*?[]* ]] && return 0
  [[ "$a" =~ (^|/)(__tests__|tests?|specs?)(/|$) ]] && return 0
  [[ "$a" =~ [._-](test|spec)s?\.[A-Za-z0-9]+$ ]] && return 0
  [[ "$a" =~ (^|/)tests?_[^/]*\.py$ ]]
}

heavy_selector() {
  heavy_test_path "$1" && return 0
  [[ $2 == 0 && -n "$1" && "$1" != -* && -e "$1" ]]
}

heavy_vitest_targeted() {
  local i doubt=0
  for ((i = $1; i < ${#w[@]}; i++)); do
    case "${w[i]}" in
      --) doubt=0 ;;
      -t | -t* | --testNamePattern | --testNamePattern=* | --changed | --changed=* | related) return 0 ;;
      --project | --config | -c | --root | -r | --dir | --reporter | --outputFile | --pool | --shard | --environment | --exclude | --maxWorkers | --minWorkers | --testTimeout | --hookTimeout | --teardownTimeout | --mode | --retry | --bail | --maxConcurrency | --slowTestThreshold | --browser.name | --coverage.provider | --coverage.reporter | --sequence.seed | --inspect-brk | --env-file)
        i=$((i + 1))
        doubt=0
        ;;
      --run | --silent | --coverage | --passWithNoTests | --allowOnly | --globals | --isolate | --no-isolate | --no-file-parallelism | --update | -u | --typecheck | --logHeapUsage | --hideSkippedTests | --no-color | --clearScreen | --*=*) doubt=0 ;;
      -*) doubt=1 ;;
      *)
        heavy_selector "${r[i]}" "$doubt" && return 0
        doubt=0
        ;;
    esac
  done
  return 1
}

heavy_pytest_targeted() {
  local i doubt=0
  for ((i = $1; i < ${#w[@]}; i++)); do
    case "${w[i]}" in
      -k | -k*) return 0 ;;
      -m | -n | -p | -c | -o | -W | -r | --rootdir | --maxfail | --tb | --junitxml | --junit-xml | --cov | --cov-report | --cov-config | --deselect | --ignore | --ignore-glob | --log-level | --log-cli-level | --log-file | --log-format | --durations | --basetemp | --confcutdir | --import-mode | --dist | --numprocesses | --timeout | --reruns | --capture | --color | --override-ini | --pyargs)
        i=$((i + 1))
        doubt=0
        ;;
      -q | -v | -vv | -vvv | -x | -s | -l | --lf | --ff | --nf | --sw | --pdb | --exitfirst | --verbose | --quiet | --last-failed | --failed-first | --new-first | --showlocals | --no-header | --disable-warnings | --*=*) doubt=0 ;;
      -*) doubt=1 ;;
      *)
        heavy_selector "${r[i]}" "$doubt" && return 0
        [[ $doubt == 0 && "${r[i]}" == *.py ]] && return 0
        doubt=0
        ;;
    esac
  done
  return 1
}

heavy_bun_test() {
  local i doubt=0
  heavy_has_flag "$1" --watch --help -h --version && return 0
  for ((i = $1; i < ${#w[@]}; i++)); do
    case "${w[i]}" in
      -t | -t* | --test-name-pattern | --test-name-pattern=*)
        class=checks
        return 0
        ;;
      --timeout | --rerun-each | --retry | --preload | -r | --require | --import | --coverage-reporter | --coverage-dir | --reporter | --reporter-outfile | --seed | --max-concurrency | --path-ignore-patterns | --cwd | --config | -c | --env-file | --tsconfig-override | --conditions | --define | -d | --loader | -l | --main-fields | --jsx-factory | --jsx-fragment | --jsx-import-source | --jsx-runtime)
        i=$((i + 1))
        doubt=0
        ;;
      --bail) doubt=1 ;;
      --only | --todo | --update-snapshots | -u | --coverage | --concurrent | --randomize | --pass-with-no-tests | --only-failures | --dots | --silent | --smol | --no-install | --*=*) doubt=0 ;;
      -*) doubt=1 ;;
      *)
        if ((doubt == 0)) || heavy_selector "${r[i]}" 1; then
          class=checks
          return 0
        fi
        doubt=0
        ;;
    esac
  done
  class=full
}

heavy_tool_class() {
  local k=$1 tool="${w[$1]##*/}"
  [[ "$tool" == @* ]] || tool="${tool%%@*}"
  k=$((k + 1))
  case "$tool" in
    vitest)
      heavy_has_arg "$k" --help -h --version -v --watch -w --ui --standalone && return 0
      case "${w[k]:-}" in
        run) k=$((k + 1)) ;;
        related) class=checks && return 0 ;;
        watch | dev | bench | init | list) return 0 ;;
      esac
      if heavy_vitest_targeted "$k"; then class=checks; else class=full; fi
      ;;
    tsc | vue-tsc | tsgo)
      heavy_has_arg "$k" --help -h --version -v --watch -w --init --showConfig || class=checks
      ;;
    oxlint | eslint)
      heavy_has_arg "$k" --help -h --version -v -V || class=checks
      ;;
    vite)
      [[ "${w[k]:-}" == build ]] && ! heavy_has_arg "$k" --watch -w && class=checks
      ;;
    build-storybook) class=full ;;
    storybook) [[ "${w[k]:-}" == build ]] && class=full ;;
    hk) [[ "${w[k]:-}" == check || "${w[k]:-}" == run ]] && class=checks ;;
    pytest | py.test)
      heavy_has_arg "$k" --help -h --version -V --co --collect-only --fixtures --markers && return 0
      if heavy_pytest_targeted "$k"; then class=checks; else class=full; fi
      ;;
  esac
  return 0
}

heavy_script_class() {
  local k=$1 name="${w[$1]}"
  k=$((k + 1))
  heavy_has_arg "$k" --watch -w watch && return 0
  case "$name" in
    *watch* | dev | dev:* | start | serve | preview | storybook | *e2e*) ;;
    build-storybook | build:storybook | storybook:build) class=full ;;
    test | test:unit | test:node | test:storybook | test:all | test:ci)
      if heavy_vitest_targeted "$k"; then class=checks; else class=full; fi
      ;;
    typecheck | typecheck:* | type-check | check-types | tsc | lint | lint:* | build | build:* | check | check:*) class=checks ;;
  esac
  return 0
}

heavy_script_or_tool() {
  heavy_script_class "$1"
  [[ -n "$class" ]] || heavy_tool_class "$1"
}

heavy_docker_run() {
  local i=$1 a c j long short det=0
  if [[ $2 == compose ]]; then
    long=' --cap-add --cap-drop --entrypoint --env --env-from-file --label --name --publish --pull --user --volume --workdir '
    short=elpuvw
  else
    long=' --add-host --annotation --attach --blkio-weight --blkio-weight-device --cap-add --cap-drop --cgroup-parent --cgroupns --cidfile --cpu-count --cpu-percent --cpu-period --cpu-quota --cpu-rt-period --cpu-rt-runtime --cpu-shares --cpus --cpuset-cpus --cpuset-mems --detach-keys --device --device-cgroup-rule --device-read-bps --device-read-iops --device-write-bps --device-write-iops --dns --dns-opt --dns-option --dns-search --domainname --entrypoint --env --env-file --expose --gpus --group-add --health-cmd --health-interval --health-retries --health-start-interval --health-start-period --health-timeout --hostname --ip --ip6 --ipc --isolation --kernel-memory --label --label-file --link --link-local-ip --log-driver --log-opt --mac-address --memory --memory-reservation --memory-swap --memory-swappiness --mount --name --network --net --network-alias --net-alias --oom-score-adj --pid --pids-limit --platform --publish --pull --restart --runtime --security-opt --shm-size --stop-signal --stop-timeout --storage-opt --sysctl --tmpfs --ulimit --user --userns --uts --volume --volume-driver --volumes-from --workdir '
    short=acehlmpuvw
  fi
  for ((; i < ${#w[@]}; i++)); do
    a="${w[i]}"
    case "$a" in
      --help) return 0 ;;
      --detach) det=1 ;;
      --detach=*)
        case "${a#--detach=}" in
          1 | t | T | true | True | TRUE) det=1 ;;
          *) det=0 ;;
        esac
        ;;
      --) break ;;
      --*=*) ;;
      --*) [[ "$long" == *" $a "* ]] && i=$((i + 1)) ;;
      -?*)
        for ((j = 1; j < ${#a}; j++)); do
          c="${a:j:1}"
          [[ "$c" == = ]] && break
          if [[ "$c" == d ]]; then
            if [[ "${a:j+1:1}" != = ]]; then
              det=1
              continue
            fi
            case "${a:j+2}" in
              1 | t | T | true | True | TRUE) det=1 ;;
              *) det=0 ;;
            esac
            break
          fi
          if [[ "$short" == *"$c"* ]]; then
            ((j + 1 < ${#a})) || i=$((i + 1))
            break
          fi
        done
        ;;
      *) break ;;
    esac
  done
  ((det == 0 && i < ${#w[@]})) && class=full
  return 0
}

heavy_compose_class() {
  local k=$1
  k=$(heavy_skip_flags "$k" -f --file -p --project-name --profile --env-file --project-directory --ansi --progress --parallel)
  case "${w[k]:-}" in
    run) heavy_docker_run $((k + 1)) compose ;;
    build) heavy_has_flag $((k + 1)) --help -h || class=full ;;
  esac
  return 0
}

heavy_docker_class() {
  local k=$1
  k=$(heavy_skip_flags "$k" --config -c --context -H --host -l --log-level --tlscacert --tlscert --tlskey)
  case "${w[k]:-}" in
    run) heavy_docker_run $((k + 1)) docker ;;
    container) [[ "${w[k + 1]:-}" == run ]] && heavy_docker_run $((k + 2)) docker ;;
    build) heavy_has_flag $((k + 1)) --help -h || class=full ;;
    image | builder | buildx) [[ "${w[k + 1]:-}" == build ]] && ! heavy_has_flag $((k + 2)) --help -h && class=full ;;
    compose) heavy_compose_class $((k + 1)) ;;
  esac
  return 0
}

heavy_build_class() {
  local k=$1 tool="${w[$1]##*/}"
  k=$((k + 1))
  case "$tool" in
    nix)
      k=$(heavy_skip_flags "$k" --extra-experimental-features --experimental-features --option:2 --log-format --store --max-jobs -j --cores --arg:2 --argstr:2 --override-input:2 --override-flake:2 -I --include --builders)
      case "${w[k]:-}" in
        build) heavy_has_flag $((k + 1)) --help --dry-run || class=full ;;
        flake) [[ "${w[k + 1]:-}" == check ]] && ! heavy_has_flag $((k + 2)) --help --no-build && class=full ;;
      esac
      ;;
    nix-build) heavy_has_flag "$k" --help --version --dry-run || class=full ;;
    darwin-rebuild)
      k=$(heavy_skip_flags "$k" --max-jobs -j --cores -I --arg:2 --argstr:2 --option:2 --flake --update-input --override-input:2 --switch-generation -G --profile-name -p --substituters --log-format)
      case "${w[k]:-}" in
        build | switch | check) heavy_has_flag $((k + 1)) --help -h || class=full ;;
      esac
      ;;
    cargo)
      [[ "${w[k]:-}" == +* ]] && k=$((k + 1))
      k=$(heavy_skip_flags "$k" -C --config -Z --color --explain --manifest-path)
      case "${w[k]:-}" in
        build | b | test | t | check | c | clippy) heavy_has_flag $((k + 1)) --help -h --version -V || class=full ;;
      esac
      ;;
    docker) heavy_docker_class "$k" ;;
    docker-compose) heavy_compose_class "$k" ;;
  esac
  return 0
}

heavy_skip_flags() {
  local k=$1 flag valued n
  shift
  while ((k < ${#w[@]})) && [[ "${w[k]}" == -* ]]; do
    flag="${w[k]}"
    k=$((k + 1))
    for valued in "$@"; do
      n=1
      [[ "$valued" == *:[0-9] ]] && n=${valued##*:} && valued=${valued%:*}
      [[ "$flag" == "$valued" ]] && k=$((k + n)) && break
    done
  done
  echo "$k"
}

heavy_resolve() {
  local k=$1 cmd0="${w[$1]##*/}" sub
  ((k < ${#w[@]})) || return 0
  case "$cmd0" in
    bunx | npx | pnpx)
      k=$(heavy_skip_flags $((k + 1)) -p --package)
      ((k < ${#w[@]})) && heavy_tool_class "$k"
      ;;
    bun)
      k=$(heavy_skip_flags $((k + 1)) --cwd --filter -F --env-file --elide-lines --config -c)
      sub="${w[k]:-}"
      case "$sub" in
        run)
          k=$(heavy_skip_flags $((k + 1)) --filter -F --elide-lines --cwd)
          ((k < ${#w[@]})) && heavy_script_or_tool "$k"
          ;;
        x)
          k=$(heavy_skip_flags $((k + 1)) -p --package)
          ((k < ${#w[@]})) && heavy_tool_class "$k"
          ;;
        test) heavy_bun_test $((k + 1)) ;;
        "" | build | install | i | add | a | remove | rm | create | c | upgrade | pm | link | unlink | init | repl | exec | publish | outdated | update | audit | info | patch | why | -*) ;;
        *) heavy_script_or_tool "$k" ;;
      esac
      ;;
    pnpm)
      k=$(heavy_skip_flags $((k + 1)) -C --dir --filter -F --workspace-concurrency --reporter)
      sub="${w[k]:-}"
      case "$sub" in
        run | run-script)
          k=$(heavy_skip_flags $((k + 1)) -C --dir --filter -F --reporter)
          ((k < ${#w[@]})) && heavy_script_or_tool "$k"
          ;;
        exec | dlx)
          k=$(heavy_skip_flags $((k + 1)) -C --dir --filter -F --package)
          ((k < ${#w[@]})) && heavy_tool_class "$k"
          ;;
        test | t) w[k]="test" && heavy_script_class "$k" ;;
        "" | install | i | add | remove | rm | update | up | list | ls | why | outdated | audit | publish | store | link | unlink | import | rebuild | prune | fetch | patch | env | setup | init | create | config | root | bin | licenses | deploy | dedupe) ;;
        *) heavy_script_or_tool "$k" ;;
      esac
      ;;
    npm)
      k=$(heavy_skip_flags $((k + 1)) --prefix --workspace -w)
      sub="${w[k]:-}"
      case "$sub" in
        run | run-script)
          k=$(heavy_skip_flags $((k + 1)) --workspace -w --prefix)
          ((k < ${#w[@]})) && heavy_script_class "$k"
          ;;
        test | t | tst) w[k]="test" && heavy_script_class "$k" ;;
        exec | x)
          k=$(heavy_skip_flags $((k + 1)) -p --package --workspace -w)
          [[ "${w[k]:-}" == -- ]] && k=$((k + 1))
          ((k < ${#w[@]})) && heavy_tool_class "$k"
          ;;
      esac
      ;;
    yarn)
      k=$(heavy_skip_flags $((k + 1)) --cwd)
      sub="${w[k]:-}"
      case "$sub" in
        run)
          ((k + 1 < ${#w[@]})) && heavy_script_or_tool $((k + 1))
          ;;
        dlx | exec)
          k=$(heavy_skip_flags $((k + 1)) -p --package)
          ((k < ${#w[@]})) && heavy_tool_class "$k"
          ;;
        "" | install | add | remove | up | upgrade | why | info | init | set | config | workspaces | workspace | link | unlink | pack | npm | plugin | constraints | dedupe | -*) ;;
        *) heavy_script_or_tool "$k" ;;
      esac
      ;;
    uv)
      [[ "${w[k + 1]:-}" == run ]] || return 0
      k=$(heavy_skip_flags $((k + 2)) --with --with-requirements --with-editable --extra --group --only-group --directory --project --package --python -p --env-file --index --index-url --default-index)
      [[ "${w[k]:-}" == -- ]] && k=$((k + 1))
      heavy_resolve "$k"
      ;;
    uvx)
      k=$(heavy_skip_flags $((k + 1)) --with --from --python -p)
      ((k < ${#w[@]})) && heavy_tool_class "$k"
      ;;
    python | python3 | python3.*)
      [[ "${w[k + 1]:-}" == -m && "${w[k + 2]:-}" == pytest ]] && heavy_tool_class $((k + 2))
      ;;
    nix | nix-build | darwin-rebuild | cargo | docker | docker-compose) heavy_build_class "$k" ;;
    *) heavy_tool_class "$k" ;;
  esac
  return 0
}

heavy_rewrite() {
  HEAVY_CMD="$1"
  local heavy="$2" dir="$3" line seg_off k ins slots at pool i hq dq sudo_re='(^|[[:space:]/;&|(])sudo([[:space:];&|)]|$)'
  local -a inserts=()
  [[ "$HEAVY_CMD" != *HEAVY_HELD* ]] || return 1
  heavy_scan "$HEAVY_CMD" || return 1
  while IFS= read -r line; do
    seg_off="${line%%:*}"
    heavy_tokenize "$seg_off" "${line#*:}"
    if [[ -n "${HEAVY_NO_SUDO:-}" ]]; then
      for ((i = 0; i < ${#r[@]}; i++)); do
        [[ "${r[i]}" =~ $sudo_re ]] && return 1
      done
    fi
    ((${#w[@]} > 0)) || continue
    k=0
    ins=-1
    while ((k < ${#w[@]})); do
      case "${w[k]}" in
        [A-Za-z_]*=*) [[ "${w[k]}" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || break ;;
        time | -p | exec | '!' | '{' | do | then | else | elif | if | while | until | env) ;;
        timeout | gtimeout)
          ((ins >= 0)) || ins=$k
          k=$(heavy_skip_flags $((k + 1)) -s -k --signal --kill-after)
          ;;
        sudo | */sudo)
          ((ins >= 0)) || ins=$k
          k=$(($(heavy_skip_flags $((k + 1)) -u -g -h -p -C -D -r -t -T -U --user --group --host --prompt --close-from --chdir --role --type --command-timeout --other-user) - 1))
          ;;
        *) break ;;
      esac
      k=$((k + 1))
    done
    ((k < ${#w[@]})) || continue
    [[ "${w[k]##*/}" != heavy ]] || continue
    ((ins >= 0)) || ins=$k
    class=""
    heavy_resolve "$k"
    [[ -n "$class" ]] || continue
    slots=2
    [[ "$class" == full ]] && slots=1
    inserts+=("$((seg_off + o[ins])):$class:$slots")
  done <<<"$HEAVY_SEGMENTS"
  ((${#inserts[@]} > 0)) || return 1
  hq="$(printf %q "$heavy")"
  dq="$(printf %q "$dir")"
  HEAVY_NEW="$HEAVY_CMD"
  for ((i = ${#inserts[@]} - 1; i >= 0; i--)); do
    IFS=: read -r at pool slots <<<"${inserts[i]}"
    HEAVY_NEW="${HEAVY_NEW:0:at}$hq --pool $pool --slots $slots --no-skip-ci --dir $dq -- ${HEAVY_NEW:at}"
  done
}

heavy_mode() {
  if [[ "$OSTYPE" == darwin* ]]; then
    HEAVY_MODE="$(/usr/bin/stat -f %Lp "$1" 2>/dev/null)"
  else
    HEAVY_MODE="$(stat -c %a "$1" 2>/dev/null)"
  fi
  [[ "$HEAVY_MODE" =~ ^[0-7]+$ ]]
}

heavy_dir_ready() {
  local d=$1 p=${1%/*}
  [[ "$d" == /* && "$d" != */ && "$d" != *//* && "$d" != */./* && "$d" != */../* && -n "$p" ]] || return 1
  [[ -d "$p" && ! -L "$p" && -O "$p" ]] || return 1
  heavy_mode "$p" && (((8#$HEAVY_MODE & 8#022) == 0)) || return 1
  if [[ ! -e "$d" && ! -L "$d" ]] && mkdir -m 700 "$d" 2>/dev/null; then
    [[ -d "$d" && ! -L "$d" && -O "$d" ]]
    return
  fi
  [[ -d "$d" && ! -L "$d" && -O "$d" ]] || return 1
  heavy_mode "$d" || return 1
  [[ "$HEAVY_MODE" == 700 ]] || chmod 700 "$d" 2>/dev/null
}

heavy_refers_to_dir() {
  local a=$1 dir=$2 v rest
  [[ "$a" == "\$HEAVY_DIR"* ]] && return 0
  for v in "$dir" "/private$dir" "${dir#/private}"; do
    [[ "$v" == /* ]] || continue
    if [[ "$a" == "$v"* ]]; then
      rest="${a:${#v}}"
      [[ -z "$rest" || "$rest" == /* || "$rest" == [*?[]* ]] && return 0
    fi
    rest="${v%/*}"
    [[ -n "$rest" && ("$a" == "$rest" || "$a" == "$rest/" || "$a" == "$rest"/[*?[]* || "$a" == "$rest"[*?[]*) ]] && return 0
  done
  return 1
}

heavy_tampers() {
  HEAVY_CMD="$1"
  local dir="$2" line k i hit del
  if ! heavy_scan "$HEAVY_CMD"; then
    [[ "$HEAVY_SEGMENTS" == UNSAFE* ]] || return 1
    local lead='(^|[;&|(`[:space:]])(sudo[[:space:]]+)?' v esc target='\$\{?HEAVY_DIR' cont=$'\\\n' flat
    for v in "$dir" "/private$dir" "${dir#/private}"; do
      [[ "$v" == /* ]] || continue
      esc="${v//./\\.}"
      target+="|${esc}([/*?\"'[:space:];&|)]|$)|${esc%/*}/?([][*?\"'[:space:];&|)]|$)"
    done
    target="(${target})"
    flat="${HEAVY_CMD//"$cont"/}"
    grep -qE "${lead}(rm|rmdir|mv|truncate|unlink|shred)[[:space:]][^;&|]*${target}" <<<"$flat" && return 0
    grep -qE "${lead}find[[:space:]][^;&|]*${target}[^;&|]*-delete" <<<"$flat" && return 0
    return 1
  fi
  while IFS= read -r line; do
    heavy_tokenize "${line%%:*}" "${line#*:}"
    k=0
    while ((k < ${#w[@]})); do
      case "${w[k]}" in
        [A-Za-z_]*=*) [[ "${w[k]}" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || break ;;
        sudo | command | builtin | exec | nohup | time | env | '!' | '{' | do | then | else | elif | if | while | until | -*) ;;
        *) break ;;
      esac
      k=$((k + 1))
    done
    ((k < ${#w[@]})) || continue
    hit=0
    del=0
    for ((i = k + 1; i < ${#w[@]}; i++)); do
      heavy_refers_to_dir "${r[i]}" "$dir" && hit=1
      [[ "${w[i]}" == -delete ]] && del=1
    done
    ((hit)) || continue
    case "${w[k]##*/}" in
      rm | rmdir | mv | truncate | unlink | shred) return 0 ;;
      find) ((del)) && return 0 ;;
    esac
  done <<<"$HEAVY_SEGMENTS"
  return 1
}
