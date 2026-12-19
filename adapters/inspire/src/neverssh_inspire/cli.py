"""List an account's running Notebooks or connect a NeverSSH worker to one."""

import argparse
import asyncio
import json
import logging
import os
import signal
import sys

from inspire import InspireClient
from inspire.accounts import account_scope
from inspire.platform.web.browser_api.jupyter_terminal import (
    _jupyter_terminal,
    _jupyter_ws_headers,
)
from inspire.platform.web.session import get_web_session
from inspire.sdk import AuthenticationError, NotebookRef, ResourceNotFoundError

from .inventory import discover
from .socket_client import terminal_socket
from .terminal import AdapterError, bridge, worker_command


async def connect(terminal, session, command):
    headers = _jupyter_ws_headers(session, terminal.ws_url)
    async with terminal_socket(terminal.ws_url, headers) as socket:
        await bridge(socket, command)


def run(args, bootstrap, target):
    command = worker_command(args.uv, args.python, bootstrap)
    with InspireClient(account=args.account) as client:
        if target is not None:
            ref = NotebookRef.from_dict(json.loads(target))
            scope = None if args.workspace == "all" else args.workspace
            notebook = client.notebooks.get(ref, workspace=scope)
        else:
            notebook = client.notebooks.get(args.notebook, workspace=args.workspace)
        if notebook.status.upper() != "RUNNING":
            raise AdapterError("Notebook is not RUNNING. Start it before connecting.")

    session = get_web_session(account=args.account)
    with _jupyter_terminal(session, notebook.ref.key, timeout_s=15) as terminal:
        if terminal is None:
            raise AdapterError(
                "Jupyter terminal unavailable. Check Notebook readiness."
            )
        asyncio.run(connect(terminal, session, command))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--account", required=True, help="Local Inspire account alias")
    parser.add_argument(
        "--workspace", help="Limit discovery to this workspace (default: all)"
    )
    parser.add_argument("--notebook", help="Static target only. Requires --workspace.")
    parser.add_argument(
        "--python", default="python3", help="Notebook interpreter (default: python3)"
    )
    parser.add_argument(
        "--uv", help="Optional Notebook uv executable to run the interpreter offline"
    )
    args = parser.parse_args()
    bootstrap = os.environ.pop("NEVERSSH_WORKER_BOOTSTRAP", "")
    listing = os.environ.pop("NEVERSSH_DISCOVER", "") == "1"
    target = os.environ.pop("NEVERSSH_TARGET", None)
    if not listing and not bootstrap:
        parser.error("Launch this adapter through a NeverSSH process target.")
    if listing or target is not None:
        if args.notebook:
            parser.error("Omit --notebook when discovery is enabled.")
    elif not args.notebook or not args.workspace:
        parser.error("Enable discovery or configure both --workspace and --notebook.")

    # On cancellation unwind the SDK context, including its terminal DELETE.
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    # SDK exceptions and logs can contain signed access URLs. Only emit fixed diagnostics.
    logging.disable(logging.CRITICAL)
    try:
        # The SDK's HTTP and WebSocket proxy resolvers consult the current account.
        with account_scope(args.account):
            if listing:
                with InspireClient(account=args.account) as client:
                    hosts = discover(client, args.workspace)
                print(json.dumps(hosts, ensure_ascii=False))
            else:
                run(args, bootstrap, target)
        return 0
    except KeyboardInterrupt:
        return 130
    except AdapterError as error:
        message = str(error)
    except AuthenticationError:
        print("Inspire login required. Check the configured account.", file=sys.stderr)
        return 77
    except ResourceNotFoundError:
        message = "Check the configured Inspire account, workspace and Notebook name."
    except TimeoutError:
        message = (
            "Inspire terminal timed out. Check Notebook readiness and connectivity."
        )
    except Exception as error:  # noqa: BLE001 - keep SDK responses and signed URLs private
        message = f"Inspire request failed ({type(error).__name__}). Check the account and Notebook access."
    print(f"neverssh-inspire: {message}", file=sys.stderr)
    return 1
