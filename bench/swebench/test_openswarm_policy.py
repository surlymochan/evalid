#!/usr/bin/env python3
"""The openswarm bench arm must opt its per-cell OPENSWARM_HOME out of
openswarm's pi isolation requirement: the bench routes the pi backend
through pi_shim.sh -> RUN_PI, not openswarm's isolated launcher. Without
the policy override the executor is unroutable ("pi requires the isolated
launcher") and every openswarm cell silently records an empty diff
(observed 45/45 in the M19 matrix).

Stdlib only, like test_shim_timeout.py: read arm_openswarm's source with
ast instead of importing arms.py (which pulls in pandas / swebench).
"""
import ast
import unittest
from pathlib import Path

ARMS = Path(__file__).resolve().parent / "harness" / "arms.py"


def _arm_openswarm_source() -> str:
    src = ARMS.read_text()
    tree = ast.parse(src)
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == "arm_openswarm":
            return ast.get_source_segment(src, node)
    raise AssertionError("arm_openswarm not found in harness/arms.py")


class OpenswarmPolicyTest(unittest.TestCase):
    def test_policy_local_opts_out_of_pi_isolation(self):
        src = _arm_openswarm_source()
        self.assertIn("policy.local.json", src)
        self.assertIn('"require_isolation": False', src)


if __name__ == "__main__":
    unittest.main()
