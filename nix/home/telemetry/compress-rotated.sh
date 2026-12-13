exec 9<"$STATE_DIR"
"$FLOCK" -n 9 || exit 0

shopt -s nullglob
for file in "$STATE_DIR"/*-size.jsonl; do
  if [ -L "$file" ] || [ ! -f "$file" ]; then
    continue
  fi
  archive="$file.zst"
  partial="$archive.tmp"
  if ! rm -f -- "$partial"; then
    echo "agent-telemetry: cannot remove stale $partial, leaving $file uncompressed" >&2
    continue
  fi
  if [ -e "$archive" ] || [ -L "$archive" ]; then
    echo "agent-telemetry: $archive already exists, leaving $file uncompressed" >&2
    continue
  fi
  if ! "$ZSTD" -q -o "$partial" -- "$file" || ! "$ZSTD" -q -t -- "$partial"; then
    echo "agent-telemetry: failed to compress $file" >&2
    rm -f -- "$partial" || true
    continue
  fi
  if ! "$PYTHON" -I "$FULL_FSYNC" "$partial"; then
    echo "agent-telemetry: cannot sync $partial, leaving $file uncompressed" >&2
    rm -f -- "$partial" || true
    continue
  fi
  if ! ln -- "$partial" "$archive" || [ ! "$partial" -ef "$archive" ]; then
    echo "agent-telemetry: cannot move $partial to $archive, leaving $file uncompressed" >&2
    rm -f -- "$partial" || true
    continue
  fi
  if ! "$PYTHON" -I "$FULL_FSYNC" "$STATE_DIR"; then
    echo "agent-telemetry: cannot sync $STATE_DIR, leaving $file uncompressed" >&2
    rm -f -- "$archive" "$partial" || true
    continue
  fi
  rm -f -- "$partial" "$file" || echo "agent-telemetry: failed to remove $file after compressing it" >&2
done
