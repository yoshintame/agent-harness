#!/usr/bin/env bash
set -eu

cd "${BASH_SOURCE[0]%/*}/../../shared/tools"
PATH="$HOME/.local/share/mise/installs/bun/latest/bin:$PATH:$HOME/.bun/bin" exec ./instruction-layers.ts codex
