#!/usr/bin/env python3
"""Tests for the outer hard timeout in harness/arms.py run_pi().

Regression test for evalid #242 (M20 slice 3 blocker): run_pi.py's own
deadline is only checked after a stdout line arrives, so when the model
endpoint hangs silently (2026-12-19: 4 pi children, 60 min, zero output;
probe 150s, events file 0 bytes) --timeout never fires. arms.run_pi()
used subprocess.run with no timeout, so the whole bench cell hung
forever and held its jobs slot. run_pi() must enforce an outer deadline
(timeout + grace for run_pi's own SIGTERM/record path), kill the whole
process group (run_pi wrapper + pi grandchild), and return rc=124 with
timed_out marked instead of hanging.

Stdlib only, like test_shim_timeout.py: arms.py imports swe_env (pandas /
swebench), so this test extracts run_pi() from the source with ast and
execs it with stubbed globals, pointing RUN_PI at a fake script.
"""
import ast
import json
import os
import shutil
import signal
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

ARMS = Path(__file__).resolve().parent / "harness" / "arms.py"


def _run_pi(fake_run_pi: Path):
    src = ARMS.read_text()
    tree = ast.parse(src)
    fn = None
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == "run_pi":
            fn = ast.get_source_segment(src, node)
    if fn is None:
        raise AssertionError("run_pi not found in harness/arms.py")
    ns = {
        "json": json,
        "os": os,
        "shutil": shutil,
        "signal": signal,
        "subprocess": subprocess,
        "time": time,
        "Path": Path,
        "RUN_PI": str(fake_run_pi),
        "RUN_PI_GRACE_S": 1,
        "pi_events_usage": lambda path: {"input": 0, "turns": 0},
    }
    exec(fn, ns)  # noqa: S102 - test-only, source is this repo's file
    return ns["run_pi"]


class TestRunPiOuterTimeout(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="run-pi-timeout-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _fake(self, body: str) -> Path:
        fake = self.tmp / "fake_run_pi.sh"
        fake.write_text("#!/usr/bin/env bash\n" + body)
        fake.chmod(0o755)
        return fake

    def test_silent_hang_returns_124_and_kills_group(self):
        # Fake run_pi: spawn a grandchild, record its pid, then hang
        # silently (no stdout) far past the timeout -- the #242 shape.
        pidfile = self.tmp / "grandchild.pid"
        fake = self._fake(
            f"sleep 30 &\n"
            f"echo $! > {pidfile}\n"
            f"sleep 30\n"
        )
        run_pi = _run_pi(fake)
        t0 = time.time()
        out = run_pi("probe", self.tmp, "prompt", self.tmp / "events",
                     timeout=1)
        wall = time.time() - t0
        self.assertLess(wall, 8, "run_pi must not hang on a silent model")
        self.assertEqual(out["rc"], 124)
        self.assertTrue(out.get("timed_out"))
        self.assertIsNone(out["record"])
        # No orphan grandchild left behind.
        gpid = int(pidfile.read_text().strip())
        for _ in range(50):
            try:
                os.kill(gpid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.1)
        else:
            self.fail(f"grandchild {gpid} still alive after outer timeout")

    def test_normal_fast_return_unchanged(self):
        fake = self._fake(
            "echo '{\"task_id\": \"probe\", \"rc\": 0, \"timed_out\": false}'\n"
        )
        run_pi = _run_pi(fake)
        out = run_pi("probe", self.tmp, "prompt", self.tmp / "events",
                     timeout=30)
        self.assertEqual(out["rc"], 0)
        self.assertFalse(out.get("timed_out"))
        self.assertEqual(out["record"]["task_id"], "probe")


if __name__ == "__main__":
    unittest.main()
