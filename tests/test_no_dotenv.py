"""A fresh process must not load a nearby .env while importing ERP modules."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class NoDotenv(unittest.TestCase):
    def test_expense_module_imports_without_shadowing_builtin_list(self):
        source = str(Path(__file__).resolve().parents[1] / "src")
        result = subprocess.run(
            [sys.executable, "-B", "-c", "import zeoerp.ledger.expenses"],
            env={**os.environ, "PYTHONPATH": source},
            capture_output=True, text=True, timeout=10, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_fresh_import_refuses_any_dotenv_read(self):
        source = str(Path(__file__).resolve().parents[1] / "src")
        worker = r'''
import builtins,io,os,pkgutil,importlib
from pathlib import Path
original_open=builtins.open
original_io_open=io.open
def guard(delegate):
    def call(path,*args,**kwargs):
        if isinstance(path,(str,bytes,os.PathLike)):
            name=Path(os.fsdecode(path)).name
            if name==".env" or name.startswith(".env."):
                raise AssertionError("ERP attempted a dotenv read")
        return delegate(path,*args,**kwargs)
    return call
builtins.open=guard(original_open)
io.open=guard(original_io_open)
import zeoerp
for module in pkgutil.walk_packages(zeoerp.__path__,zeoerp.__name__+"."):
    importlib.import_module(module.name)
assert "ERP_DOTENV_POISON" not in os.environ
'''
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / ".env").write_text("ERP_DOTENV_POISON=must-not-load\n")
            result = subprocess.run(
                [sys.executable, "-B", "-c", worker], cwd=directory,
                env={"PATH": os.environ.get("PATH", ""), "PYTHONPATH": source,
                     "PYTHONDONTWRITEBYTECODE": "1"},
                capture_output=True, text=True, timeout=10, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
