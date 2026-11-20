"""Exercise the real lightweight guard and non-mutating developer helpers."""
import contextlib
import importlib.util
import io
import os
import stat
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("erp_dev_tools", ROOT / "scripts/dev.py")
dev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dev)


class PushGuardTests(unittest.TestCase):
    def invoke(self, destination, source="refs/heads/work", sha="a" * 40):
        row = f"{source} {sha} {destination} {'b' * 40}\n"
        return subprocess.run(["sh", str(ROOT / "scripts/pre-push")],
                              input=row, text=True, capture_output=True)

    def test_main_rejected_for_any_source_including_deletion(self):
        for source, sha in [("refs/heads/main", "a" * 40),
                            ("refs/heads/work", "a" * 40),
                            ("(delete)", "0" * 40)]:
            with self.subTest(source=source):
                result = self.invoke("refs/heads/main", source, sha)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("REFUSED", result.stderr)

    def test_work_and_tag_targets_allowed(self):
        for destination in ["refs/heads/work", "refs/heads/main-fix", "refs/tags/main"]:
            self.assertEqual(self.invoke(destination).returncode, 0)

    def test_main_in_multi_ref_push_rejected(self):
        data = "refs/heads/a a refs/heads/a b\nrefs/heads/b a refs/heads/main b\n"
        result = subprocess.run(["sh", str(ROOT / "scripts/pre-push")],
                                input=data, text=True, capture_output=True)
        self.assertNotEqual(result.returncode, 0)


class HelperTests(unittest.TestCase):
    def test_hook_install_idempotent_and_preserves_existing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            # Never inherit a build host's shared core.hooksPath in a test.
            subprocess.run(["git", "-C", str(root), "config", "core.hooksPath", ".git/hooks"], check=True)
            (root / "scripts").mkdir()
            (root / "scripts/pre-push").write_bytes((ROOT / "scripts/pre-push").read_bytes())
            with patch.object(dev, "ROOT", root), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(dev.hooks(), 0)
                hook = dev.hook_path()
                before = hook.stat().st_mtime_ns
                self.assertTrue(dev.hook_installed())
                self.assertEqual(dev.hooks(), 0)
                self.assertEqual(hook.stat().st_mtime_ns, before)
                hook.write_text("#!/bin/sh\nexit 7\n")
                self.assertEqual(dev.hooks(), 1)
                self.assertEqual(hook.read_text(), "#!/bin/sh\nexit 7\n")

    def test_configured_hook_path_and_symlink_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            subprocess.run(["git", "-C", str(root), "config", "core.hooksPath", "custom-hooks"], check=True)
            (root / "scripts").mkdir()
            (root / "scripts/pre-push").write_bytes((ROOT / "scripts/pre-push").read_bytes())
            (root / "custom-hooks").mkdir()
            target = root / "preserved"
            target.write_text("do not overwrite")
            (root / "custom-hooks/pre-push").symlink_to(target)
            with patch.object(dev, "ROOT", root), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(dev.hook_path(), root / "custom-hooks/pre-push")
                self.assertEqual(dev.hooks(), 1)
                self.assertEqual(target.read_text(), "do not overwrite")

    def test_non_directory_hook_parent_refuses_without_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            parent = root / "disabled-hooks"
            parent.write_text("runner policy")
            subprocess.run(["git", "-C", str(root), "config", "core.hooksPath", str(parent)], check=True)
            output = io.StringIO()
            with patch.object(dev, "ROOT", root), contextlib.redirect_stdout(output):
                self.assertFalse(dev.hook_installed())
                self.assertEqual(dev.hooks(), 1)
            self.assertIn("FIX pre-push", output.getvalue())
            self.assertNotIn("Traceback", output.getvalue())
            self.assertEqual(parent.read_text(), "runner policy")
            self.assertTrue(parent.is_file())

    def test_unreadable_existing_hook_returns_fix_without_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            hook = Path(directory) / "pre-push"
            hook.write_text("#!/bin/sh\nexit 7\n")
            output = io.StringIO()
            with patch.object(dev, "hook_installed", side_effect=PermissionError("denied")), \
                    contextlib.redirect_stdout(output):
                self.assertEqual(dev.hooks(), 1)
            self.assertIn("FIX pre-push", output.getvalue())
            self.assertNotIn("Traceback", output.getvalue())
            self.assertEqual(hook.read_text(), "#!/bin/sh\nexit 7\n")

    def test_clean_preserves_fifo_and_all_other_entries(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build = root / ".build"
            build.mkdir()
            fifo = build / "special.pyc"
            os.mkfifo(fifo)
            cache = build / "cache.pyc"
            cache.write_bytes(b"synthetic cache")
            with patch.object(dev, "ROOT", root), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(dev.clean(), 1)
            self.assertTrue(stat.S_ISFIFO(fifo.lstat().st_mode))
            self.assertEqual(cache.read_bytes(), b"synthetic cache")

    def test_clean_removes_only_regular_generated_cache_tree(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / ".build" / "pycache" / "cache.pyc"
            cache.parent.mkdir(parents=True)
            cache.write_bytes(b"synthetic cache")
            preserved = root / "evidence.pdf"
            preserved.write_bytes(b"preserve")
            with patch.object(dev, "ROOT", root), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(dev.clean(), 0)
            self.assertFalse((root / ".build").exists())
            self.assertEqual(preserved.read_bytes(), b"preserve")

    def test_clean_refuses_unknown_content_and_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build = root / ".build"
            build.mkdir()
            (build / "evidence.pdf").write_bytes(b"preserve")
            with patch.object(dev, "ROOT", root), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(dev.clean(), 1)
                self.assertEqual((build / "evidence.pdf").read_bytes(), b"preserve")


if __name__ == "__main__":
    unittest.main()
