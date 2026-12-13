dir=$(dirname "$TARGET")

has_acl() {
  local listing
  listing=$(/bin/ls -ledq -- "$1")
  [[ $listing == *$'\n'* ]]
}

if [ -L "$dir" ]; then
  echo "agent-harness: refusing to install $TARGET: $dir is a symlink" >&2
  exit 1
fi

install -d -o root -g wheel -m 0755 "$dir"
/bin/chmod -N "$dir"

foreign=$(
  find "$dir" -mindepth 1 -print0 |
    while IFS= read -r -d '' entry; do
      if [ "$entry" = "$TARGET" ]; then
        continue
      fi
      owner_mode=$(stat -c '%u %a' -- "$entry")
      acl=
      if has_acl "$entry"; then
        acl=+
      fi
      if [ -n "$acl" ] || [ "${owner_mode% *}" != 0 ] ||
        ((8#${owner_mode#* } & 8#022)); then
        stat -c "  %A$acl %U:%G %n" -- "$entry"
      fi
    done
)

if [ -n "$foreign" ]; then
  {
    echo "agent-harness: refusing to install $TARGET:"
    echo "Claude Code reads every managed file under $dir, so each entry there must be owned by root, not writable by group or others, and carry no ACL (marked +)."
    echo "Fix or remove these entries:"
    echo "$foreign"
  } >&2
  exit 1
fi

if [ -f "$TARGET" ] && [ ! -L "$TARGET" ] &&
  [ "$(stat -c '%u:%g:%a' "$TARGET")" = "0:0:644" ] &&
  ! has_acl "$TARGET" &&
  cmp -s "$SOURCE" "$TARGET"; then
  exit 0
fi

tmp=$(mktemp "$dir/.$(basename "$TARGET").XXXXXX")
trap 'rm -f "$tmp"' EXIT
/bin/chmod -N "$tmp"
cp "$SOURCE" "$tmp"
chown root:wheel "$tmp"
chmod 0644 "$tmp"
mv -fT "$tmp" "$TARGET"

echo "agent-harness: installed $TARGET" >&2
