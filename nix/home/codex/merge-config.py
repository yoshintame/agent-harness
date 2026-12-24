import sys
from pathlib import Path

import tomlkit
from tomlkit.exceptions import TOMLKitError


def replace(target, key, value):
    if key not in target or target[key] != value:
        target.pop(key, None)
        target[key] = value


def write(path, text):
    temporary = path.with_name(path.name + ".tmp")
    temporary.unlink(missing_ok=True)
    temporary.touch(mode=0o600)
    temporary.write_text(text, encoding="utf-8")
    temporary.replace(path)


source, config = map(Path, sys.argv[1:])
exists = config.exists() or config.is_symlink()
try:
    previous = config.read_text(encoding="utf-8") if exists else ""
    live = tomlkit.parse(previous)
except (OSError, TOMLKitError) as error:
    sys.exit(f"error: cannot read {config.resolve()}: {error}")

for key, value in tomlkit.parse(source.read_text(encoding="utf-8")).items():
    if isinstance(value, dict):
        table = live.setdefault(key, tomlkit.table())
        for name, item in value.items():
            replace(table, name, item)
    else:
        replace(live, key, value)

merged = tomlkit.dumps(live)
if config.is_symlink() or merged != previous:
    config.parent.mkdir(parents=True, exist_ok=True)
    if exists:
        write(config.with_name(config.name + ".bak"), previous)
    write(config, merged)
