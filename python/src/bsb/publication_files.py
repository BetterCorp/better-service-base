"""Read bounded, project-local files intended for public publication."""
from pathlib import Path
import os
import stat


def read_publication_file(project_root: str | Path, path: str) -> str:
    root = Path(project_root).resolve(strict=True)
    if not isinstance(path, str) or Path(path).is_absolute() or ".." in Path(path).parts:
        raise ValueError("Documentation must stay within the project")
    source = (root / path).resolve(strict=True)
    if not source.is_relative_to(root):
        raise ValueError("Documentation must stay within the project")
    if not source.is_file():
        raise ValueError("Documentation must be a regular file")
    with source.open("rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Documentation must be a regular file")
        data = stream.read(1_000_001)
    if len(data) > 1_000_000:
        raise ValueError("Documentation exceeds 1,000,000 bytes")
    return data.decode("utf-8")
