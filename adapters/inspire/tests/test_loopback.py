"""Exercise the checked-out NeverSSH client against the adapter on a real PTY."""

import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class LoopbackTest(unittest.TestCase):
    def test_cold_and_cached_workspace(self):
        source = Path(__file__).resolve()
        repo = source.parents[3]
        entry = os.environ.get("NEVERSSH_TEST_ENTRYPOINT", "src/index.ts")
        with tempfile.TemporaryDirectory() as directory:
            lab = Path(directory).resolve()
            remote = lab / "notebook"
            # The Notebook's PATH deliberately has no uv. Only the fixed target
            # opts into the offline launcher by absolute path.
            tools = remote / "bin"
            tools.mkdir(parents=True)
            for name in ("stty", "bash"):
                (tools / name).symlink_to(shutil.which(name))
            (tools / "python3").symlink_to(sys.executable)
            (lab / "ssh_config").write_text("Host lab dev-server\n")
            config = lab / "config.json"
            # The CLI's interpreter wrapper substitutes a private PTY for the
            # network. The import path must be the application supplied by MCP.
            local = lab / "venv" / "bin"
            local.mkdir(parents=True)
            interpreter = local / "python"
            shim = [
                shutil.which("uv"),
                "--quiet",
                "run",
                "--offline",
                "--no-project",
                "--no-config",
                "--python",
                sys.executable,
                "python",
                "-I",
                "-B",
                str(source.with_name("loopback.py")),
                str(remote),
            ]
            interpreter.write_text(
                "#!/bin/sh\nset -eu\n"
                'test "$1 $2 $3" = "-E -B -u"\nshift 3\n'
                + ('test -f "$1"\n' if entry.endswith((".js", ".mjs")) else "")
                + "exec "
                + shlex.join(shim)
                + ' "$@"\n'
            )
            interpreter.chmod(0o700)
            (local / "inspire").write_text(f"#!{interpreter}\nexit 1\n")
            (local / "inspire").chmod(0o700)
            (lab / "inspire").symlink_to(local / "inspire")
            targets = {
                "lab": {
                    "type": "process",
                    "command": shim[0],
                    "args": [
                        *shim[1:],
                        str(source.parents[1] / "src"),
                        "--account",
                        "test",
                        "--uv",
                        shutil.which("uv"),
                        "--python",
                        sys.executable,
                        "--workspace",
                        "研究空间",
                        "--notebook",
                        "lab",
                    ],
                },
            }
            config.write_text(
                json.dumps({"sshConfig": "./ssh_config", "targets": targets})
            )

            def doctor(*targets):
                result = subprocess.run(
                    [
                        "bun",
                        "run",
                        entry,
                        "doctor",
                        *targets,
                        "--inspire",
                        "test",
                        "--config",
                        str(config),
                    ],
                    cwd=repo,
                    env=dict(
                        os.environ,
                        HOME=str(lab),
                        PATH=str(lab) + os.pathsep + os.environ["PATH"],
                    ),
                    timeout=30,
                    text=True,
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)

            inventory = doctor()
            self.assertNotIn("opaque-key", json.dumps(inventory))
            servers = {row["host"]: row.get("label") for row in inventory["servers"]}
            discovered = "inspire/lab"
            self.assertEqual(servers.pop(discovered), "研究空间 / lab")
            self.assertEqual(sorted(servers), ["dev-server", "lab", "process/lab"])
            self.assertFalse((remote / ".neverssh").exists())
            for target in (discovered, "process/lab"):
                self.assertEqual(doctor(target)["home"], str(remote))
                self.assertEqual(
                    len(list((remote / ".neverssh/builds").glob("*/worker.py"))), 1
                )
