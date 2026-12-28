"""Only regular files and directories are allowed in Stardust archives."""
import os
import shutil
import sys
import tarfile
from pathlib import Path

LIMIT = 8 * 1024**3
COUNT = 250_000
COMPRESSED_LIMIT = 2 * 1024**3
PACKAGE = {"apps", "node_modules", "lifecycle", "package.json", "version.json"}
MANAGER_FILES = {"manage.mjs", "files.mjs", "running-port.mjs", "archive.py"}
UNSAFE = {".git", ".env", "shared", "backups", "config.toml"}
SANDBOX_DIST_DIRS = {
    "apps/server/dist/sandbox",
    "apps/server/dist/sandbox/scripts",
    "apps/server/dist/sandbox/containers",
    "apps/server/dist/sandbox/containers/sandbox-base",
    "apps/server/dist/sandbox/docs",
}
SANDBOX_DIST_FILES = {
    "apps/server/dist/sandbox/scripts/install-linux-runtime.sh",
    "apps/server/dist/sandbox/scripts/build-base-image.sh",
    "apps/server/dist/sandbox/scripts/verify-linux-runtime.mjs",
    "apps/server/dist/sandbox/scripts/verify-linux-worker-unit.mjs",
    "apps/server/dist/sandbox/containers/sandbox-base/Containerfile",
    "apps/server/dist/sandbox/containers/sandbox-base/stardust-sandbox-hold",
    "apps/server/dist/sandbox/docs/sandbox-runtime-s1.md",
}


class BoundedHeader(tarfile.TarInfo):
    def _proc_pax(self, stream):
        if self.size > 32768 or self.type == tarfile.XGLTYPE:
            raise ValueError("UNSAFE_ARCHIVE")
        return super()._proc_pax(stream)

    def _proc_gnulong(self, stream):
        if self.size > 32768:
            raise ValueError("UNSAFE_ARCHIVE")
        return super()._proc_gnulong(stream)

    def _proc_sparse(self, stream):
        raise ValueError("UNSAFE_ARCHIVE")


def extract(archive, destination, kind):
    if kind not in {"package", "manager", "backup"}:
        raise ValueError("INVALID_OPERATION")
    package = kind in {"package", "manager"}
    permitted = PACKAGE if package else {"shared", "backup.json"}
    root = Path(destination)
    seen = set()
    files = set()
    parents = set()
    total = 0
    with tarfile.open(archive, "r|gz", ignore_zeros=False, tarinfo=BoundedHeader) as source:
        for item in source:
            parts = item.name.split("/")
            if (len(seen) >= COUNT or item.name in seen or parts[0] not in permitted
                    or any(not p or p in {".", ".."} or "\\" in p or ":" in p
                           or any(ord(c) < 32 or ord(c) == 127 for c in p) for p in parts)
                    or not (item.isdir() or item.isreg()) or item.sparse is not None):
                raise ValueError("UNSAFE_ARCHIVE")
            if package and (any(p in UNSAFE for p in parts)
                    or (parts[0] == "lifecycle" and not (len(parts) == 1 and item.isdir() or len(parts) == 2 and item.isreg() and parts[1] in MANAGER_FILES))
                    or (parts[0] == "apps" and parts[:3] not in
                        [["apps"], ["apps", "server"], ["apps", "web"],
                         ["apps", "server", "dist"], ["apps", "web", "dist"]])
                    or (parts[:4] == ["apps", "server", "dist", "sandbox"]
                        and not ((item.isdir() and item.name in SANDBOX_DIST_DIRS)
                                 or (item.isreg() and item.name in SANDBOX_DIST_FILES)))):
                raise ValueError("UNSAFE_ARCHIVE")
            if (parts[0] in {"shared", "apps", "node_modules"} and len(parts) == 1 and not item.isdir()
                    or parts[0] in {"backup.json", "package.json", "version.json"} and (len(parts) != 1 or not item.isreg())):
                raise ValueError("UNSAFE_ARCHIVE")
            seen.add(item.name)
            if len(parts) > 128 or len(item.name.encode("utf-8")) > 4096:
                raise ValueError("ARCHIVE_LIMIT")
            ancestors = ["/".join(parts[:i]) for i in range(1, len(parts))]
            if any(parent in files for parent in ancestors) or (item.isreg() and item.name in parents):
                raise ValueError("UNSAFE_ARCHIVE")
            parents.update(ancestors)
            if len(parents) > COUNT:
                raise ValueError("ARCHIVE_LIMIT")
            if item.isreg():
                files.add(item.name)
            total += item.size
            if total > LIMIT or (item.name == "backup.json" and item.size > 32768) or (item.isdir() and item.size):
                raise ValueError("ARCHIVE_LIMIT")
            if package and parts[0] == "lifecycle" and item.size > 1024 * 1024:
                raise ValueError("ARCHIVE_LIMIT")
            if kind == "manager" and parts[0] not in {"lifecycle", "version.json", "package.json"}:
                continue
            if kind == "manager" and parts[0] in {"version.json", "package.json"} and item.size > 65536:
                raise ValueError("ARCHIVE_LIMIT")
            output = root.joinpath(*parts)
            if item.isdir():
                output.mkdir(parents=True, exist_ok=True)
            else:
                output.parent.mkdir(parents=True, exist_ok=True)
                with output.open("xb") as handle:
                    shutil.copyfileobj(source.extractfile(item), handle, 128 * 1024)
                output.chmod(0o644 if package else 0o600)
    if kind == "backup" and not (root / "shared").is_dir():
        raise ValueError("INVALID_BACKUP")
    if kind == "manager" and not ({
            "version.json", "package.json", "apps/server/dist/main.js", "apps/web/dist/index.html",
            "node_modules/@iarna/toml/package.json", "node_modules/@tencent-connect/qqbot-nodejs/package.json",
            *("lifecycle/" + name for name in MANAGER_FILES),
    } <= files):
        raise ValueError("UNSAFE_ARCHIVE")
    if package:
        for folder, dirs, _files in os.walk(root):
            for name in dirs:
                Path(folder, name).chmod(0o755)
        root.chmod(0o755)


class BoundedWriter:
    def __init__(self, stream, limit):
        self.stream = stream
        self.limit = limit
        self.written = 0
        self.name = ""

    def write(self, data):
        self.written += len(data)
        if self.written > self.limit:
            raise ValueError("ARCHIVE_LIMIT")
        return self.stream.write(data)

    def tell(self):
        return self.stream.tell()

    def flush(self):
        return self.stream.flush()


def backup(archive, shared, metadata):
    meta_stat = Path(metadata).lstat()
    if not os.path.isfile(metadata) or os.path.islink(metadata) or meta_stat.st_size > 32768:
        raise ValueError("ARCHIVE_LIMIT")
    entries = 1
    total = meta_stat.st_size

    def validate(item):
        nonlocal entries, total
        parts = item.name.split("/")
        if any(not p or p in {".", ".."} or "\\" in p or ":" in p
               or any(ord(c) < 32 or ord(c) == 127 for c in p) for p in parts):
            raise ValueError("UNSAFE_STORAGE")
        source = Path(shared).joinpath(*parts[1:])
        if not (item.isreg() or item.isdir()) or (item.isreg() and source.lstat().st_nlink != 1):
            raise ValueError("UNSAFE_STORAGE")
        if item.isdir():
            item.size = 0
        entries += 1
        if entries > COUNT:
            raise ValueError("ARCHIVE_LIMIT")
        total += item.size
        if total > LIMIT:
            raise ValueError("ARCHIVE_LIMIT")
        return item

    archive_path = Path(archive)
    try:
        with archive_path.open("xb") as raw_file:
            bounded = BoundedWriter(raw_file, COMPRESSED_LIMIT)
            with tarfile.open(fileobj=bounded, mode="w:gz", compresslevel=3, dereference=False) as output:
                output.add(shared, arcname="shared", filter=validate)
                output.add(metadata, arcname="backup.json", recursive=False)
    except BaseException:
        try:
            archive_path.unlink()
        except FileNotFoundError:
            pass
        raise


def exchange(first, second):
    # Linux renameat2 atomically exchanges a directory and a symlink as well as two symlinks.
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    result = libc.renameat2(-100, os.fsencode(first), -100, os.fsencode(second), 2)
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


if __name__ == "__main__":
    try:
        operation, first, second, third = sys.argv[1:]
        if operation == "extract":
            extract(first, second, third)
        elif operation == "backup":
            backup(first, second, third)
        elif operation == "exchange":
            exchange(first, second)
        else:
            raise ValueError("INVALID_OPERATION")
    except (OSError, ValueError, tarfile.TarError) as error:
        print(type(error).__name__, str(error), file=sys.stderr)
        sys.exit(1)
