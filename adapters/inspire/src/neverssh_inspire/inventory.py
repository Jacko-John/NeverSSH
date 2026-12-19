"""Discover running Notebooks owned by the selected account without opening terminals."""

import hashlib
import json
import unicodedata

from inspire.sdk import AuthenticationError, InspireError


def workspaces(client, workspace):
    if workspace and workspace != "all":
        yield client.workspaces.get(workspace)
        return
    cursor = None
    while True:
        page = client.workspaces.list(limit=100, cursor=cursor)
        yield from page.items
        cursor = page.next_cursor
        if cursor is None:
            return


def host_entry(workspace, notebook):
    ref = notebook.ref
    # The client binds sessions to the resource ID even when its short name changes.
    identity = json.dumps([ref.account, ref.base_url, ref.workspace_id, ref.key])
    name = unicodedata.normalize("NFC", notebook.name.lower())
    slug = "".join(ch if ch.isalnum() or ch in "_.-" else "-" for ch in name)[:48]
    display = f"{workspace.name} / {notebook.name}"
    label = "".join(ch if ch.isprintable() else " " for ch in display)[:120]
    return {
        "id": hashlib.sha256(identity.encode()).hexdigest()[:16],
        "name": slug.strip("-.") or "nb",
        "label": label,
        "ref": json.dumps(ref.to_dict(), ensure_ascii=False, separators=(",", ":")),
    }


def discover(client, workspace):
    hosts = []
    incomplete = False
    for space in workspaces(client, workspace):
        try:
            # The SDK scopes each page to the current user. A typed workspace
            # ref also avoids name-based lookup in accounts with duplicate names.
            for notebook in client.notebooks.iter(space.ref, status="RUNNING"):
                if notebook.status.upper() == "RUNNING":
                    hosts.append(host_entry(space, notebook))
        except AuthenticationError:
            raise
        except (InspireError, TimeoutError):
            if workspace and workspace != "all":
                raise
            incomplete = True
    return {"hosts": hosts, "incomplete": incomplete}
