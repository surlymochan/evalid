#!/usr/bin/env python3
"""Tests for the openflow drive prompt in harness/arms.py (M20 slice 2, #238).

Small-matrix evidence (raw-m20s2): with the drive sequence only in the
repo AGENTS.md, 2/3 openflow drivers never invoked the workflow and the
third stopped at tdd-red for a missing --tdd-red-command. The prompt
itself must carry the exact commands, both tdd flags, and the resume
instruction. Stdlib only, ast-read like test_planner_prompt.py.
"""
import ast
import unittest
from pathlib import Path

ARMS = Path(__file__).resolve().parent / "harness" / "arms.py"
SWE_ENV = Path(__file__).resolve().parent / "harness" / "swe_env.py"


def _drive_prompt() -> str:
    tree = ast.parse(ARMS.read_text())
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "OPENFLOW_DRIVE":
                    value = ast.literal_eval(node.value)
                    assert isinstance(value, str)
                    return value
    raise AssertionError("OPENFLOW_DRIVE not found in arms.py")


class OpenflowDrivePrompt(unittest.TestCase):
    def test_prompt_carries_exact_drive_sequence(self):
        prompt = _drive_prompt()
        self.assertIn("xflow goal set", prompt)
        self.assertIn("xflow workflow run yolo", prompt)
        self.assertIn('--tdd-red-command "{test_cmd}"', prompt)
        self.assertIn('--tdd-green-command "{test_cmd}"', prompt)
        self.assertIn("resume", prompt)

    def test_prompt_carries_outside_workflow_discipline(self):
        # M21 slice 3a (#248): slice-2 small matrix outside-workflow was
        # 60/131 turns — 41 pre-goal exploration, 8 fixed suffix. The
        # prompt must carry the budget, batching, help ban, gate ack,
        # and stop-at-completion that compress both ends.
        prompt = _drive_prompt()
        self.assertIn("pre-workflow budget of 4 turns", prompt)
        self.assertIn("at least 3", prompt)
        self.assertIn("parallel", prompt)
        self.assertIn("xflow gate ack <phase>", prompt)
        self.assertIn("Never run `xflow --help`", prompt)
        self.assertIn("stop immediately", prompt)
        self.assertIn("no git diff/status", prompt)

    def test_prompt_carries_late_phase_discipline(self):
        # M21 slice 3b (#252): small2 verify+archive was 35/92 turns and
        # 41% of tokens, prefix still 5-18 turns/cell vs the 4 budget.
        # The prompt must carry the late-phase budgets, the artifact
        # archaeology ban, seal_partition trust, and the hard turn-3
        # workflow start.
        prompt = _drive_prompt()
        self.assertIn("starting\nlate is the failure mode", prompt)
        self.assertIn("verify-consistency gets at most\n3 turns", prompt)
        self.assertIn("archive at most 1 turn", prompt)
        self.assertIn("do not re-read plan.md", prompt)
        self.assertIn("seal_partition", prompt)
        self.assertIn("sealed_unchanged", prompt)
        self.assertIn("single resume command", prompt)

    def test_arm_uses_drive_prompt_with_tdd_command(self):
        src = ARMS.read_text()
        self.assertIn("OPENFLOW_DRIVE.format(test_cmd=E.tdd_command(inst, venv))", src)
        self.assertNotIn("Use the installed workflow tool for this change.", src)

    def test_tdd_command_is_single_runnable_command(self):
        src = SWE_ENV.read_text()
        self.assertIn("def tdd_command(", src)
        # No parenthetical alternative: the string is passed as a shell
        # command to the tdd atom verbatim.
        body = src.split("def tdd_command(")[1].split("def test_files")[0]
        self.assertNotIn("(or ", body)


if __name__ == "__main__":
    unittest.main()
