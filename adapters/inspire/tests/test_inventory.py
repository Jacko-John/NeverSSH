"""The SDK enumerates the selected account's own Notebooks in each workspace."""

import json
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, call

from inspire.sdk import AuthenticationError, NotebookRef, TransportError
from neverssh_inspire.inventory import discover, host_entry


def notebook(space, key, name="same", status="RUNNING"):
    ref = NotebookRef(name, "research", "https://example.invalid", key, space.ref)
    return SimpleNamespace(name=name, ref=ref, status=status)


class InventoryTest(unittest.TestCase):
    def setUp(self):
        self.client = MagicMock()
        self.cpu = SimpleNamespace(name="CPU资源空间", ref="cpu")
        self.gpu = SimpleNamespace(name="分布式训练空间", ref="gpu")
        self.client.workspaces.list.side_effect = [
            SimpleNamespace(items=[self.cpu], next_cursor="next"),
            SimpleNamespace(items=[self.gpu], next_cursor=None),
        ]

    def test_all_pages_and_only_running_across_workspaces(self):
        cpu = [notebook(self.cpu, str(i), name=f"node-{i}") for i in range(25)]
        stopped = notebook(self.cpu, "stopped", status="STOPPED")
        self.client.notebooks.iter.side_effect = [
            iter([*cpu, stopped]),
            iter([notebook(self.gpu, "new", name="中文")]),
        ]
        result = discover(self.client, None)
        self.assertFalse(result["incomplete"])
        self.assertEqual(len(result["hosts"]), 26)
        self.assertEqual(result["hosts"][-1]["label"], "分布式训练空间 / 中文")
        self.assertNotIn("stopped", str(result))
        self.assertEqual(
            self.client.workspaces.list.call_args_list,
            [call(limit=100, cursor=None), call(limit=100, cursor="next")],
        )
        self.assertEqual(
            self.client.notebooks.iter.call_args_list,
            [call("cpu", status="RUNNING"), call("gpu", status="RUNNING")],
        )
        self.client.notebooks.get.assert_not_called()

    def test_workspace_filter_and_empty_results(self):
        self.client.workspaces.get.return_value = self.gpu
        self.client.notebooks.iter.return_value = []
        self.assertEqual(
            discover(self.client, self.gpu.name), {"hosts": [], "incomplete": False}
        )
        self.client.workspaces.get.assert_called_once_with(self.gpu.name)
        self.client.workspaces.list.assert_not_called()
        self.client.notebooks.iter.assert_called_once_with(
            self.gpu.ref, status="RUNNING"
        )

    def test_same_name_and_recreated_notebooks_keep_distinct_addresses(self):
        first = notebook(self.cpu, "first")
        original = host_entry(self.cpu, first)
        self.assertEqual(original["name"], "same")
        self.assertEqual(original, host_entry(self.cpu, first))
        self.assertEqual(NotebookRef.from_dict(json.loads(original["ref"])), first.ref)
        ids = {
            original["id"],
            host_entry(self.gpu, notebook(self.gpu, "first"))["id"],
            host_entry(self.cpu, notebook(self.cpu, "recreated"))["id"],
        }
        self.assertEqual(len(ids), 3)
        row = host_entry(self.gpu, notebook(self.gpu, "two", name="中文\n\u202e训练"))
        self.assertTrue(row["label"].isprintable())
        self.assertRegex(row["id"], r"^[0-9a-f]{16}$")
        self.assertEqual(row["name"], "中文--训练")
        self.assertEqual(
            host_entry(self.gpu, notebook(self.gpu, "box", "H100"))["name"], "h100"
        )

    def test_partial_workspace_failure_preserves_other_results_without_raw_errors(self):
        self.client.notebooks.iter.side_effect = [
            TransportError("private-url"),
            iter([notebook(self.gpu, "ok")]),
        ]
        result = discover(self.client, "all")
        self.assertTrue(result["incomplete"])
        self.assertNotIn("private-url", str(result))
        self.assertEqual(result["hosts"][0]["label"], "分布式训练空间 / same")

    def test_auth_failure_does_not_look_like_an_empty_inventory(self):
        self.client.notebooks.iter.side_effect = AuthenticationError("login required")
        with self.assertRaises(AuthenticationError):
            discover(self.client, None)
        self.assertEqual(self.client.notebooks.iter.call_count, 1)
