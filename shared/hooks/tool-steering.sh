#!/usr/bin/env bash
# Pre-tool hook: soft-redirect package managers to preferred alternatives.

set -euo pipefail

input="$(cat)"
cmd="$(echo "$input" | jq -r '.tool_input.command // ""')"

if [[ -z "$cmd" ]]; then
  exit 0
fi

# Blank out the contents of quoted strings before matching. A package-manager
# name (or a segment delimiter like | & ;) inside a grep pattern, echo message,
# or commit message is not a command invocation and must not trigger the hook.
# Single quotes are literal in shell; double quotes are close enough for this
# heuristic. We preserve everything outside quotes, so real invocations such as
# `npm run "build"` still match.
scan="$(printf '%s' "$cmd" | sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g")"

deny() {
  local reason="$1"
  jq -n --arg r "$reason" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: $r
    }
  }'
  exit 0
}

zsh_trap() {
  local transcript
  transcript="$(jq -r 'select(has("turn_id") and .tool_target_is_remote != true) | .transcript_path // empty' <<<"$input")"
  [[ -f "$transcript" && "$(grep -m1 -oE '<shell>[a-z]+</shell>' "$transcript" | head -n1)" == "<shell>zsh</shell>" ]] || return 1
  perl -0777 -e '
    $_ = shift;
    s/(?<!<)<<(-?)[ \t]*[\\"\x27]?(\w+)["\x27]?([^\n]*)\n.*?^\t*\2$/$3/gsm;
    s@\$\x27(?:\\.|[^\x27\\])*\x27|\x27[^\x27]*\x27|\\.|"((?:\\.|[^"\\])*)"|(?<![^\s;&|()])#[^\n]*@
      my ($s, $gone) = ($1 // "", $& =~ /^(?:#|\\\n)/); $s =~ s/\\.//gs;
      $gone ? "" : join "", "Q", $s =~ /\$\{[^}]*|\$\w+/g @gse;
    s/(\bcase\s[^\n;]*?\sin\s|;;)(?!\s*esac\b)\s*\(?[^();&\n]*\)/$1\n/g;
    s/=~\s+\K\S+/$& =~ tr{()|}{Q}r/ge;
    my $start = qr/(?:^|[;&|(){\n]|\b(?:do|then|else|if|elif|while|until|time)\s)\s*(?:!\s+)?(?:\w+=\S*\s+)*/;
    my $args = qr/(?:[ \t]+[^\s;&|()<>]+)*?[ \t]+/;
    my $zero_index = !/\b(?:declare|local|typeset)\s+-\w*A/ && /
      (?| \bfor\s+(\w+)\s+in\s[^;\n]*?(?<![\w\$])0(?!\w)
        | \bfor\s*\(\(\s*(\w+)\s*=\s*0\b[^\n]*?\)\)
        | (?<![\w\$-])(\w+)=0(?![\w.]) )
      (?: (?! \b\1(?:\+\+|\+?=(?!=)) | \+\+\1\b | \bfor\s+\1\b ) . )*
      \$\{\#?\w+\[\$?\{?\1(?!\w|\s*\+)
    /sx;
    exit !($zero_index
      || /$start(?:(?:local|declare|typeset|export|readonly)$args)?(?:status=|path=(?!\())/
      || /$start(?:for[ \t]+|read$args)(?:status|path)(?![^\s;&|()<>])/
      || /\$\{?(?:PIPESTATUS|BASH_REMATCH)\b|\$\{!\w|\$\{\w+\[0\]/);
  ' -- "$cmd"
}

if zsh_trap; then
  deny "Codex runs this command in zsh, where assigning \`status\` or \`path\`, \$PIPESTATUS, BASH_REMATCH, \${!v} and array index 0 (\${a[0]}, or \${a[\$i]} with i from 0) fail or give wrong results. Rename the variable, or run the script as \`bash -c '...'\` in single quotes."
fi

# Skip when the command invokes a remote-execution wrapper anywhere — pip/npm
# inside ssh/scp/rsync args run on the remote host, where uv/bun may be absent.
# Recognise segment boundaries: line start, ; & | ( `, and shell keywords
# (do/then/else) that introduce a fresh simple command.
if echo "$scan" | grep -qE '(^|[;&|`(]|\b(do|then|else)\b)[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*(ssh|scp|rsync)([[:space:]]|$)'; then
  exit 0
fi

if echo "$scan" | grep -qE '(^|[;&|`(]\s*)(npm|yarn)\s' \
   && ! echo "$scan" | grep -qE '(^|[;&|`(]\s*)(FORCE_NPM=1|FORCE_YARN=1)\s' \
   && ! echo "$scan" | grep -qE '(^|[;&|`(]\s*)npm\s+view\s'; then
  deny "Prefer bun over npm/yarn. Common substitutions: npm install -> bun install, npm run X -> bun run X, npm test -> bun run test, npx X -> bunx X. If the project genuinely requires npm/yarn, prefix the command with the matching force flag, e.g. \`FORCE_NPM=1 npm ci\` or \`FORCE_YARN=1 yarn install\`. The flag must appear at the start of the command (or right after a segment delimiter like ; && || |)."
fi

if echo "$scan" | grep -qE '(^|[;&|`(]\s*)(pip|pip3)\s' \
   && ! echo "$scan" | grep -qE '(^|[;&|`(]\s*)FORCE_PIP=1\s'; then
  deny "Prefer uv over pip. Common substitutions: pip install X -> uv pip install X, pip install -r req.txt -> uv pip install -r req.txt. If you genuinely need pip directly, prefix the command with the force flag, e.g. \`FORCE_PIP=1 pip install X\`. The flag must appear at the start of the command (or right after a segment delimiter like ; && || |)."
fi

exit 0
