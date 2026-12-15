"""Read bounded, project-local files intended for public publication."""
from contextlib import ExitStack
import errno
from pathlib import Path, PureWindowsPath
import os
import stat


LIMIT = 1_000_000
_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)


def _is_link_like(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & _REPARSE_POINT)


def _check_components(root: Path, parts: tuple[str, ...]) -> os.stat_result:
    source = root
    info = source.lstat()
    for part in parts:
        source /= part
        info = source.lstat()
        if _is_link_like(info):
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
    candidate_path = Path(path) if isinstance(path, str) else None
    # Path.is_absolute() misses rooted-without-drive and drive-relative Windows
    # paths in some Python versions. Reject every platform anchor before joining.
    if (candidate_path is None or candidate_path.anchor or PureWindowsPath(path).anchor
            or ".." in candidate_path.parts):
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
                candidate = root.joinpath(*parts)
                try:
                    candidate.resolve(strict=True).relative_to(root)
                except ValueError as error:
                    raise ValueError("Documentation must stay within the project") from error
                fd = os.open(candidate, flags | getattr(os, "O_NOFOLLOW", 0))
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
