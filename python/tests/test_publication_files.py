"""Dependency-free regression checks, also collected by pytest."""
import importlib.util
from pathlib import Path
import tempfile
import unittest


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

    def test_project_documentation_and_internal_link(self):
        (self.root / "internal.md").symlink_to("README.md")
        for path in ("README.md", "internal.md"):
            self.assertEqual(read_publication_file(self.root, path), "public documentation")

    def test_parent_absolute_and_symlink_escapes(self):
        (self.root / "linked.md").symlink_to(self.base / "outside.md")
        (self.root / "linked-dir").symlink_to(self.base, target_is_directory=True)
        for path in ("../outside.md", str(self.base / "outside.md"), "linked.md", "linked-dir/outside.md"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                read_publication_file(self.root, path)

    def test_oversized_and_non_regular_files(self):
        (self.root / "large.md").write_bytes(b"x" * 1_000_001)
        for path in ("large.md", "."):
            with self.subTest(path=path), self.assertRaises((ValueError, IsADirectoryError)):
                read_publication_file(self.root, path)


if __name__ == "__main__":
    unittest.main()
