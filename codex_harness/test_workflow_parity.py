import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import browser_artifacts as browser
import install_workflow_hook
import workflow


class WorkflowTests(unittest.TestCase):
    def test_annotation_preserves_queue_and_matches_once(self):
        with tempfile.TemporaryDirectory() as d, patch.object(workflow, "STATE", Path(d)):
            page = {"data": [{"id": "q1", "input": [{"type": "text", "text": "please continue"}]}]}
            with patch.object(workflow, "queue_page", return_value=page):
                result = workflow.inbox_annotate("thread1", "q1", "Completed in the previous step")
                self.assertTrue(result["delivery_preserved"])
                self.assertEqual(workflow.inbox_peek("thread1")["data"][0]["id"], "q1")
            self.assertEqual(workflow.prompt_context({"session_id": "other", "prompt": "please continue"}), {})
            event = {"session_id": "thread1", "prompt": "please continue"}
            self.assertIn("additionalContext", workflow.prompt_context(event)["hookSpecificOutput"])
            self.assertEqual(workflow.prompt_context(event), {})

    def test_recovery_requires_scope_and_exact_turn(self):
        with tempfile.TemporaryDirectory() as d, patch.object(workflow, "STATE", Path(d)):
            with self.assertRaises(ValueError):
                workflow.autopilot_recover("thread1", "turn1")
            (Path(d) / "scopes").mkdir()
            (Path(d) / "scopes/thread1.md").write_text("Review the parser")
            with patch.object(workflow, "rpc", return_value={"turnId": "turn1"}) as rpc:
                workflow.autopilot_recover("thread1", "turn1")
                self.assertEqual(rpc.call_args.args[1]["expectedTurnId"], "turn1")
                self.assertIn("Review the parser", rpc.call_args.args[1]["input"][0]["text"])

    def test_hook_install_idempotent(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "hooks.json"
            install_workflow_hook.install(p, False)
            self.assertFalse(p.exists())
            install_workflow_hook.install(p, True)
            self.assertIn("Already", install_workflow_hook.install(p, True))


class ArtifactTests(unittest.TestCase):
    def test_har_redacts_query(self):
        result = browser.har_summary({"log": {"entries": [{"request": {"url": "https://user:pw@example.com/a?token=secret"},
            "response": {"status": 200}, "time": 12}]}}, 10)
        self.assertEqual(result["slowest"][0]["url"], "https://example.com/a")

    def test_cpu_heap_trace(self):
        cpu = browser.cpu_summary({"nodes": [{"id": 1, "callFrame": {"functionName": "f"}}],
                                   "samples": [1, 1], "timeDeltas": [1000, 2000]}, 3)
        self.assertEqual(cpu["top"][0]["value"], 3)
        heap = browser.heap_summary({"snapshot": {"meta": {"node_fields": ["type", "name", "self_size"],
             "node_types": [["object"], "string", "number"]}}, "nodes": [0, 0, 32], "strings": ["A"]}, 3)
        self.assertEqual(heap["self_bytes"], 32)
        trace = browser.trace_summary({"traceEvents": [{"ph": "X", "name": "RunTask", "dur": 60000}]}, 3)
        self.assertEqual(trace["long_tasks"][0]["ms"], 60)

    def test_outside_workspace_rejected(self):
        with self.assertRaises(ValueError):
            browser.artifact("/etc/passwd")


class InboxTests(unittest.TestCase):
    def test_records_only_prompt_and_final(self):
        import user_inbox
        with tempfile.TemporaryDirectory() as d, patch.object(user_inbox, "STATE", Path(d)):
            event = {"session_id": "s", "turn_id": "t", "prompt": "hello", "reasoning": "private"}
            user_inbox.record(event)
            user_inbox.record({**event, "last_assistant_message": "done"}, final=True)
            turns = user_inbox.user_inbox_read()["turns"]
            self.assertEqual(turns[0]["prompt"], "hello")
            self.assertEqual(turns[0]["final"], "done")
            self.assertNotIn("reasoning", turns[0])


