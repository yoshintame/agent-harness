import fcntl
import os
import sys

for path in sys.argv[1:]:
    try:
        fd = os.open(path, os.O_RDONLY)
        try:
            fcntl.fcntl(fd, fcntl.F_FULLFSYNC)
        finally:
            os.close(fd)
    except OSError as error:
        sys.exit(f"agent-telemetry: F_FULLFSYNC failed on {path}: {error.strerror}")
