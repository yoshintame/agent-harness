#!/usr/bin/env bash

set -euo pipefail

input="$(cat)"
tool="$(jq -r '.tool_name // ""' <<<"$input")"
cwd="$(jq -r '.cwd // ""' <<<"$input")"

deny() {
  jq -n --arg r "$1" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: $r
    }
  }'
  exit 0
}

fifo_reason="This path is a named pipe (FIFO), most likely a 1Password Environments mounted .env. Reading it puts secret values into the transcript. Let the consuming program read it, or list variable names via the 1Password MCP list_variables tool."

std_stream_re='^/dev/(stdin|stdout|stderr|fd/[0-9]+)$|^/proc/[^/]+/fd/[0-9]+$'

paths=()
if [[ "$tool" == "Read" || "$tool" == "Grep" ]]; then
  path="$(jq -r '.tool_input.file_path // .tool_input.path // ""' <<<"$input")"
  [[ -z "$path" ]] || paths=("$path")
else
  cmd="$(jq -r '.tool_input.command // ""' <<<"$input")"
  [[ -n "$cmd" ]] || exit 0
  words="$(tr $';|&()<>`"\'\\' ' ' <<<"$cmd")"
  read -ra paths -d '' <<<"$words" || true
fi

for p in ${paths[@]+"${paths[@]}"}; do
  case "$p" in
    \~/*) p="$HOME/${p:2}" ;;
    \$HOME/*) p="$HOME/${p:6}" ;;
    \$\{HOME\}/*) p="$HOME/${p:8}" ;;
    /*) ;;
    *) [[ -z "$cwd" ]] || p="$cwd/$p" ;;
  esac
  if [[ -p "$p" && ! "$p" =~ $std_stream_re ]]; then
    deny "$fifo_reason"
  fi
done

[[ "$tool" != "Read" && "$tool" != "Grep" ]] || exit 0

lead='(if|elif|while|until|then|do|else|!|\{)'
wrapper='(sudo|env|command|exec|time|nohup|nice|timeout|xargs)([[:space:]]+(-[^[:space:]]*([[:space:]]+[^-[:space:]][^[:space:]]*)?|[0-9][0-9.]*[smhd]?))*'
assignment="[A-Za-z_][A-Za-z0-9_]*=(\"[^\"]*\"|'[^']*'|[^[:space:]]*)"
op_re="(^|[;&|(\`])[[:space:]]*((${lead}|${wrapper}|${assignment})[[:space:]]+)*op[[:space:]]+"
if ! grep -qE "$op_re" <<<"$cmd"; then
  exit 0
fi

reason="1Password secret values must not enter the agent's context. Use secrets via 'op run' with op:// references, and inspect items with the op-secrets skill's op-meta.ts (metadata only)."

if grep -qE "${op_re}read([[:space:]]|$)" <<<"$cmd"; then
  deny "Blocked 'op read': it prints the secret value. $reason"
fi
if grep -qE -- '--reveal|--otp|--no-masking' <<<"$cmd"; then
  deny "Blocked --reveal / --otp / --no-masking: they expose secret values. $reason"
fi
if grep -qE "${op_re}item[[:space:]]+(get|create|edit)([[:space:]]|$)" <<<"$cmd" &&
  grep -qE -- '--format[=[:space:]]+json|OP_FORMAT=json' <<<"$cmd"; then
  deny "Blocked JSON output of 'op item get/create/edit': it contains concealed field values in plaintext. $reason"
fi
if grep -qE "${op_re}inject([[:space:]]|$)" <<<"$cmd" &&
  ! grep -qE -- '(^|[[:space:]])(-o|--out-file)([=[:space:]]|$)' <<<"$cmd"; then
  deny "Blocked 'op inject' without -o: it prints the rendered secrets to stdout. Write to a file with -o and do not read that file. $reason"
fi
if grep -qE "${op_re}document[[:space:]]+get([[:space:]]|$)" <<<"$cmd" &&
  ! grep -qE -- '(^|[[:space:]])(-o|--out-file)([=[:space:]]|$)' <<<"$cmd"; then
  deny "Blocked 'op document get' without -o: it prints the document to stdout. $reason"
fi
if grep -qE "${op_re}(service-account|connect[[:space:]]+token)[[:space:]]+create([[:space:]]|$)" <<<"$cmd"; then
  deny "Blocked token creation: 'op service-account create' / 'op connect token create' print the new token. $reason"
fi

exit 0
