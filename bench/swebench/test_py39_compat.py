#!/usr/bin/env python3
"""Python 3.9 compatibility of the shipped xflow tree (M19 slice 2, evalid #232).

The workflow engine spawns atoms with the cell's `python3`
(`src/core/workflow-executor.js` spawns `python3`), and the cell venv
python comes from the dataset — pylint-4551 pins 3.9.25. PEP 604 `X | Y`
unions in annotations are evaluated at def time, so on 3.9 they raise
`TypeError: unsupported operand type(s) for |` at import: the m19s1 cell's
workflow died at phase 1 (change-init) on exactly this, in
`xflow/scripts/common.py:57` (`cwd: str | Path | None`), and the driver
then did 69 turns outside any governed surface. README only promises
"Python 3", so the shipped tree must import on 3.9.

Locks in, for every .py under <repo>/xflow:
1. No 3.10+ syntax: the file parses with `feature_version=(3, 9)`.
2. Every `|` operator is either inside an annotation — in which case the
   file must carry `from __future__ import annotations` so it is never
   evaluated — or a set/dict/int operation that is valid on 3.9.
3. (Dynamic, on the two shared libs) `common.run`'s annotations are
   strings after import, i.e. PEP 563 deferred them and no def-time
   evaluation happened; both shared libs import cleanly.
Stdlib only.
"""
import ast
import importlib.util
import inspect
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent.parent
XFLOW = REPO / "xflow"

# Runtime `|` shapes that are valid on Python 3.9: set/dict unions and
# ints. Anything else in a runtime position (a bare type name, a call
# returning a type) is a latent 3.9 crash and must move into an annotation
# or be rewritten with typing.Union / Optional.
_RUNTIME_OK_CALLS = {"set", "frozenset", "dict"}


def _annotation_ids(tree: ast.AST) -> set[int]:
    ids: set[int] = set()

    def mark(node):
        for n in ast.walk(node):
            ids.add(id(n))

    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for arg in (*node.args.args, *node.args.kwonlyargs, *node.args.posonlyargs):
                if arg.annotation is not None:
                    mark(arg.annotation)
            if node.args.vararg is not None and node.args.vararg.annotation is not None:
                mark(node.args.vararg.annotation)
            if node.args.kwarg is not None and node.args.kwarg.annotation is not None:
                mark(node.args.kwarg.annotation)
            if node.returns is not None:
                mark(node.returns)
        elif isinstance(node, ast.AnnAssign) and node.annotation is not None:
            mark(node.annotation)
    return ids


def _runtime_pipe_ok(node: ast.BinOp) -> bool:
    def ok(n) -> bool:
        if isinstance(n, (ast.Set, ast.Dict, ast.SetComp, ast.DictComp)):
            return True
        if isinstance(n, ast.Constant) and isinstance(n.value, int):
            return True
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in _RUNTIME_OK_CALLS:
            return True
        if isinstance(n, ast.BinOp) and isinstance(n.op, ast.BitOr):
            return ok(n.left) and ok(n.right)
        return False

    return ok(node.left) and ok(node.right)


def _has_future_annotations(tree: ast.AST) -> bool:
    for node in tree.body:
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
            continue  # module docstring
        if isinstance(node, ast.ImportFrom) and node.module == "__future__":
            return any(a.name == "annotations" for a in node.names)
        return False
    return False


def _display(path: Path) -> str:
    try:
        return str(path.relative_to(REPO))
    except ValueError:
        return str(path)


def _check_file(path: Path) -> list[str]:
    problems: list[str] = []
    disp = _display(path)
    src = path.read_text(errors="replace")
    try:
        tree = ast.parse(src, feature_version=(3, 9))
    except SyntaxError as e:
        return [f"{disp}: not Python 3.9 syntax: {e}"]
    ann_ids = _annotation_ids(tree)
    has_annotation_pipe = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Match):
            problems.append(f"{disp}:{node.lineno}: match statement needs Python 3.10+")
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            if id(node) in ann_ids:
                has_annotation_pipe = True
            elif not _runtime_pipe_ok(node):
                problems.append(
                    f"{disp}:{node.lineno}: runtime `|` outside an annotation "
                    "is a Python 3.9 crash risk — move it into an annotation or rewrite "
                    "with typing.Union / Optional"
                )
    if has_annotation_pipe and not _has_future_annotations(tree):
        problems.append(
            f"{disp}: PEP 604 union in an annotation but no "
            "`from __future__ import annotations` — it is evaluated at def time and "
            "crashes on Python 3.9"
        )
    return problems


class Py39CompatTest(unittest.TestCase):
    def test_xflow_tree_is_python39_clean(self):
        files = sorted(p for p in XFLOW.rglob("*.py") if "__pycache__" not in p.parts)
        self.assertTrue(files, "no .py files found under xflow/")
        problems = []
        for path in files:
            problems.extend(_check_file(path))
        self.assertEqual(problems, [], "\n".join(problems))

    def test_shared_libs_import_and_defer_annotations(self):
        # The two shared libs whose import crashed the m19s1 cell's workflow
        # at phase 1 (common.py via B2b, tdd_lib.py via the I6 atoms).
        scripts = XFLOW / "scripts"
        atoms = XFLOW / "atoms"
        for d in (str(scripts), str(atoms)):
            if d not in sys.path:
                sys.path.insert(0, d)
        try:
            loaded = {}
            for name in ("common", "tdd_lib"):
                spec = importlib.util.spec_from_file_location(
                    f"_m19s2_{name}",
                    (scripts if name == "common" else atoms) / f"{name}.py",
                )
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
                loaded[name] = mod
            ann = inspect.signature(loaded["common"].run).parameters["cwd"].annotation
            self.assertIsInstance(
                ann, str,
                f"common.run 'cwd' annotation was evaluated at def time ({ann!r}); "
                "expected a string under `from __future__ import annotations`",
            )
        finally:
            for d in (str(scripts), str(atoms)):
                if d in sys.path:
                    sys.path.remove(d)


if __name__ == "__main__":
    unittest.main()
