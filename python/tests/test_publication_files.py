"""Dependency-free regression checks, also collected by pytest."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import os
import stat
from types import SimpleNamespace


spec = importlib.util.spec_from_file_location(
    "publication_files", Path(__file__).parents[1] / "src/bsb/publication_files.py"
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
read_publication_file = module.read_publication_file


class PublicationFilesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.root = self.base / "project"
        self.root.mkdir()
        (self.base / "outside.md").write_text("private fixture")
        (self.root / "README.md").write_text("public documentation")

    def test_project_documentation(self):
        self.assertEqual(read_publication_file(self.root, "README.md"), "public documentation")

    def test_internal_and_dangling_links_are_rejected(self):
        (self.root / "internal.md").symlink_to("README.md")
        (self.root / "dangling.md").symlink_to("absent.md")
        (self.root / "internal-dir").symlink_to(".", target_is_directory=True)
        for path in ("internal.md", "dangling.md", "internal-dir/absent.md"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                read_publication_file(self.root, path, missing_ok=True)

    def test_missing_files_are_optional_only_when_requested(self):
        for path in ("absent.md", "absent/child.md"):
            with self.subTest(path=path):
                self.assertIsNone(read_publication_file(self.root, path, missing_ok=True))
                with self.assertRaises(FileNotFoundError):
                    read_publication_file(self.root, path)

    def test_parent_absolute_and_symlink_escapes(self):
        (self.root / "linked.md").symlink_to(self.base / "outside.md")
        (self.root / "linked-dir").symlink_to(self.base, target_is_directory=True)
        for path in ("../outside.md", "../absent.md", str(self.base / "outside.md"), str(self.base / "absent.md"), "linked.md", "linked-dir/outside.md"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                read_publication_file(self.root, path, missing_ok=True)

    def test_windows_anchored_paths_are_rejected_on_every_platform(self):
        for path in (r"\\outside.md", r"C:\\outside.md", r"C:relative.md"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                read_publication_file(self.root, path, missing_ok=True)

    def test_windows_reparse_points_are_link_boundaries(self):
        info = SimpleNamespace(st_mode=stat.S_IFDIR, st_file_attributes=0x400)
        self.assertTrue(module._is_link_like(info))

    def test_oversized_and_non_regular_files(self):
        (self.root / "large.md").write_bytes(b"x" * 1_000_001)
        for path in ("large.md", "."):
            with self.subTest(path=path), self.assertRaises((ValueError, IsADirectoryError)):
                read_publication_file(self.root, path, missing_ok=True)

    def test_utf8_byte_limit(self):
        (self.root / "unicode.md").write_bytes("é".encode() * 500_000)
        self.assertEqual(len(read_publication_file(self.root, "unicode.md")), 500_000)
        with (self.root / "unicode.md").open("ab") as stream:
            stream.write(b"x")
        with self.assertRaises(ValueError):
            read_publication_file(self.root, "unicode.md")

    @unittest.skipUnless(os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW"), "requires descriptor-relative no-follow opens")
    def test_final_symlink_swap_is_rejected(self):
        original_open = os.open
        def swapping_open(path, flags, *args, **kwargs):
            if path == "README.md":
                (self.root / "README.md").unlink()
                (self.root / "README.md").symlink_to(self.base / "outside.md")
            return original_open(path, flags, *args, **kwargs)
        with patch.object(os, "open", swapping_open), patch.object(os, "supports_dir_fd", {swapping_open}):
            with self.assertRaises(ValueError):
                read_publication_file(self.root, "README.md", missing_ok=True)

    @unittest.skipUnless(os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW"), "requires descriptor-relative no-follow opens")
    def test_parent_swap_keeps_opened_directory(self):
        (self.root / "sub").mkdir()
        (self.root / "sub/doc.md").write_text("original documentation")
        outside = self.base / "outside-dir"
        outside.mkdir()
        (outside / "doc.md").write_text("replacement fixture")
        original_open = os.open
        def swapping_open(path, flags, *args, **kwargs):
            fd = original_open(path, flags, *args, **kwargs)
            if path == "sub":
                (self.root / "sub").rename(self.root / "pinned")
                (self.root / "sub").symlink_to(outside, target_is_directory=True)
            return fd
        with patch.object(os, "open", swapping_open), patch.object(os, "supports_dir_fd", {swapping_open}):
            self.assertEqual(read_publication_file(self.root, "sub/doc.md"), "original documentation")

    @unittest.skipUnless(os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW"), "requires descriptor-relative no-follow opens")
    def test_replacement_after_open_reads_original_handle(self):
        original_open = os.open
        def swapping_open(path, flags, *args, **kwargs):
            fd = original_open(path, flags, *args, **kwargs)
            if path == "README.md":
                (self.root / "README.md").unlink()
                (self.root / "README.md").symlink_to(self.base / "outside.md")
            return fd
        with patch.object(os, "open", swapping_open), patch.object(os, "supports_dir_fd", {swapping_open}):
            self.assertEqual(read_publication_file(self.root, "README.md"), "public documentation")


if __name__ == "__main__":
    unittest.main()
