"""Read bounded, project-local files intended for public publication."""
from contextlib import ExitStack
import errno
from pathlib import Path
import os
import stat


LIMIT = 1_000_000


def _check_components(root: Path, parts: tuple[str, ...]) -> os.stat_result:
    source = root
    info = source.lstat()
    for part in parts:
        source /= part
        info = source.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise ValueError("Documentation links are not allowed")
    return info


def _read_open_file(fd: int) -> str:
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        raise ValueError("Documentation must be a regular file")
    # dup shares the already-validated open file; no pathname is reopened.
    with os.fdopen(os.dup(fd), "rb") as stream:
        data = stream.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError("Documentation exceeds 1,000,000 bytes")
    return data.decode("utf-8")


def read_publication_file(project_root: str | Path, path: str, *, missing_ok: bool = False) -> str | None:
    root = Path(project_root).resolve(strict=True)
    if not isinstance(path, str) or Path(path).is_absolute() or ".." in Path(path).parts:
        raise ValueError("Documentation must stay within the project")
    parts = Path(path).parts
    if not parts:
        raise ValueError("Documentation must be a regular file")
    flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        with ExitStack() as stack:
            if os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY"):
                # Anchor every lookup to the opened parent, refusing links atomically.
                directory_flags = flags | os.O_DIRECTORY | os.O_NOFOLLOW
                parent = os.open(root, directory_flags)
                stack.callback(os.close, parent)
                for part in parts[:-1]:
                    parent = os.open(part, directory_flags, dir_fd=parent)
                    stack.callback(os.close, parent)
                fd = os.open(parts[-1], flags | os.O_NOFOLLOW, dir_fd=parent)
            else:
                # Portable fallback: pin the opened file and compare identity before
                # reading. Concurrent ancestor changes/ABA are not fully excluded.
                expected = _check_components(root, parts)
                fd = os.open(root.joinpath(*parts), flags | getattr(os, "O_NOFOLLOW", 0))
                stack.callback(os.close, fd)
                actual = os.fstat(fd)
                after = _check_components(root, parts)
                if not os.path.samestat(expected, actual) or not os.path.samestat(actual, after):
                    raise ValueError("Documentation changed while opening")
                return _read_open_file(fd)
            stack.callback(os.close, fd)
            return _read_open_file(fd)
    except FileNotFoundError:
        if missing_ok:
            return None
        raise
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOTDIR):
            raise ValueError("Documentation links and non-directory parents are not allowed") from error
        raise
