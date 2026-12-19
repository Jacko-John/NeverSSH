# NeverSSH v1.0 Architecture & Design Rationale

This document records **why** NeverSSH is designed the way it is in v1.0, what **target contexts** it serves, and which **safety invariants** must remain intact for future maintainers and coding agents.

---

## 1. Motivation & Core Goals

NeverSSH exists to let any MCP-capable agent operate remote servers (and, when needed, the local machine itself) with the same ergonomics and safety discipline as operating locally—while consuming as little prompt context as possible.

Three goals govern every interface decision:

1. **Local-grade ergonomics across every host**: Operating a remote Linux host—or treating the local machine as a host—should feel direct and uniform, not like managing low-level SSH session state by hand.
2. **Minimal context footprint**: Both static overhead (tool count, JSON schemas, server instructions, companion skill prose) and dynamic overhead (unnecessary setup round trips, repeated rule dumps, verbose boilerplate) directly compete with the user's task context.
3. **Claude Code–grade safety guardrails**: Lower context cost must never come from letting the agent act blindly. Every guardrail aligned with Claude Code's tool semantics (see `docs/tasks/001`–`007`) is intentional and non-negotiable.

### Why v1.0 broke away from v0.x

In v0.x, NeverSSH grew from a remote-only SSH proxy into 15 `ssh_*` tools with ~15k characters of MCP init/schema overhead (plus ~13.6k in `skills/neverssh/SKILL.md`):

- **Two-handle friction**: Seven tools repeated mutually exclusive `connection_id` and `workspace_id` fields, and starting work required three setup calls (`ssh_discover` → `ssh_connect` → `ssh_workspace_open`) plus memorizing opaque hex IDs.
- **Fragmented peripheral tools**: Connection management took 4 tools, tasks took 3, and `ssh_upload`/`ssh_download` duplicated nearly identical 8-field schemas (23% of total schema bytes) with mismatched `camelCase` parameters (`localPath`/`remotePath`/`expectedSha256`) versus `snake_case` everywhere else.
- **Bolted-on local & personal context**: `--enable-local` coupled personal rules and personal skills to calling `ssh_connect({host:"local"})`, so agents working directly on an SSH host never received personal skills, repeated `connect` calls re-dumped the full personal profile into context, and `local` hard-required `uv` instead of preferring system `python3`.

v1.0 resolves these structural issues while keeping the proven execution engine and all safety rails intact.

---

## 2. Target Context: Two Classes of Agents

NeverSSH is built for **all** MCP agents, which fall into two distinct operating environments:

| Agent Class | Examples | What the Agent Already Has | What NeverSSH Should Provide |
| --- | --- | --- | --- |
| **Native coding agents** (default mode) | Claude Code, Codex, Cursor, Antigravity | Local file Read/Write/Edit, local Bash, local personal rules (`~/.claude/` / `~/.agents/`), local personal skills | **Remote SSH hosts only**, remote project workspaces (`AGENTS.md`, project skills, Git status), and minimal context overhead with zero overlap against built-in local tools |
| **Capability-limited / standalone agents** | Desktop/Web/GUI MCP clients, sandboxed or minimal agents without local file/shell/skill tooling | MCP tool calling only | Everything above **plus**: treating the local machine as a first-class host (`local`), supplying host-level personal rules & personal skills (`profile`), and optional `destructiveHint: false` for clients that prompt on every destructive tool call |

### Three Orthogonal Capability Switches

Rather than hardcoding assumptions about the client, v1.0 exposes three flat independent settings in `~/.neverssh/config.json` (with CLI flag overrides):

```json
{
  "local": false,
  "profile": false,
  "destructiveHints": true
}
```

- `local` (`--local`): Exposes `local` as a standard host running the same worker protocol under the current OS account.
- `profile` (`--profile`): `boolean | { enabled?, rules?, skills? }`. Loads personal rules and personal skills from the MCP host (defaulting to `~/.neverssh/AGENTS.md` and `~/.neverssh/skills`, configurable when passed as an object).
- `destructiveHints` (`--no-destructive-hints`): Controls whether mutating MCP tools advertise `destructiveHint: true`.
- `--standalone`: Convenience CLI flag that enables both `local` and `profile` (leaving `destructiveHints` independently configurable).

When both `local` and `profile` are `false` (the default), native coding agents pay zero context or capability overlap.

---

## 3. Non-Negotiable Safety Guardrails (Claude Code Parity)

Future changes **must preserve** every guardrail below unless an explicit product decision revises it:

1. **Read-before-Edit & full-revision tracking** (`docs/tasks/003`, `007`):
   - `edit_file` and overwriting an existing file via `write_file` require a remembered complete read of the current file revision (or a qualifying single-file `bash` view that printed file text on stdout, or a prior write/upload in this MCP instance).
   - A `PARTIAL view` read does **not** unlock editing until every page of the same revision has been read.
   - Re-reading a file modified externally notifies the model; commits check the expected `sha256` under a per-path mutation lock and write atomically (temp file + `fsync` + `os.replace` / `os.link`).
2. **Whole-file > 256 KiB refusal** (`docs/tasks/002`, `007`):
   - Unpaged whole-file reads—and any paged range whose selected lines exceed 256 KiB or cover remaining content over 256 KiB through EOF—fail explicitly rather than silently truncating.
   - In v1.0, the refusal message includes the file's byte size and line count so the agent can choose `offset`/`limit` or switch to `rg` without guessing.
3. **Rule delivery gates before file access** (`docs/tasks/006`, `007`):
   - In a workspace, `read_file`, `write_file`, `edit_file`, and `transfer` inspect applicable `AGENTS.md` files from workspace root to target path (including resolved symlink ancestors) before touching the payload.
   - Any undelivered, modified, or removed rule pauses the call with `WORKSPACE_RULES_CHANGED` and returns the rule delta; the agent reads it and retries the same call.
   - `bash` executes in its `cwd` and attaches any new `cwd` rule delta as a separate text block on its first result.
   - When `profile.enabled` is `true`, undelivered or changed personal rules apply the same gate (`PROFILE_RULES_CHANGED`) before file operations if the session has not yet received them, and attach once to informational/Bash calls otherwise.
4. **Edit & encoding fidelity** (`docs/tasks/001`, `005`):
   - Identical `old_string` and `new_string` fail with `NO_CHANGES` without touching disk.
   - Successful edits return a `cat -n` preview around the first replacement.
   - Non-UTF-8 text reads lossily with U+FFFD; `edit_file` remains strict UTF-8; `write_file` refuses to overwrite non-UTF-8 files with text containing U+FFFD.
   - Recognized binary extensions are refused up front; PNG/JPEG/GIF/WebP return native MCP `image` blocks within the 9 MiB serialized response budget; `.ipynb` renders cells and saved outputs.
5. **Command semantics & lifecycle** (`docs/tasks/004`):
   - `bash` runs fresh non-interactive `bash --noprofile --norc -c` with stdin at EOF and no PTY; shell state never leaks across commands.
   - Benign exit code `1` for standalone `rg`/`grep`/`find`/`diff`/`test`/`[`/`git diff`/`git grep` is not an MCP error.
   - Foreground `wait_seconds` defaults to 120 (max 600); `task(action="output")` defaults to 30 (max 300) and supports `-1` to wait until completion.
   - **No silent reconnect/replay**: An unexpected `CONNECTION_LOST` marks that host/connection lost and refuses implicit auto-reconnect until the caller explicitly reconnects after inspecting state.
6. **Security boundaries**:
   - OpenSSH uses argument arrays with `BatchMode=yes`, `StrictHostKeyChecking=yes`, no agent/X11/port forwarding, no `LocalCommand`, and never accepts model-supplied SSH flags, passwords, or private keys.
   - `allow` / `deny` govern both requested aliases and resolved endpoints (including `local`).
   - `localTransferRoots` restricts canonical local transfer paths (including symlinks) when nonempty.
   - Workspace file tools cannot escape the canonical workspace root (while acknowledging `bash` retains OS/SSH account permissions and is not a sandbox).

---

## 4. Target Architecture

### 4.1 Unified `target` Addressing & Lazy Connection

Every host- or project-scoped operation takes a single `target` parameter instead of mutually exclusive `connection_id` and `workspace_id` fields:

- **`ws_<8hex>`** → **Workspace mode**: Full workspace boundary, relative paths from project root, `AGENTS.md` gating, project skills.
- **`<host>`** (e.g. `dev-server`, `local`) → **Host mode with lazy connect**: Reuses an existing ready default connection for that host, or connects automatically on first use (subject to `access` policy). Relative paths resolve from target HOME.
- **`conn_<8hex>`** → **Explicit connection handle**: Returned by `host(action="connect")` (essential when overriding `user` or `port` away from SSH config defaults).

`workspace_open` accepts a `<host>` or `conn_<8hex>` as `target` and connects lazily when needed, collapsing the common project startup flow from three calls (`discover` → `connect` → `workspace_open`) to one.

**Lost-connection discipline**:
- A clean `host(action="close", target=...)` removes the connection cleanly; subsequent calls to that host may lazy-connect again.
- An unexpected transport failure transitions the connection to `lost` and records the host alias as lost. Subsequent calls targeting that host (or any `ws_...` on it) fail with `CONNECTION_LOST` until the caller explicitly runs `host(action="connect", target=...)`. Never silently reconnect after a drop.

### 4.2 Nine-Tool Surface (No `ssh_` Prefix)

Core file and shell primitives stay dedicated (matching Claude Code's 4 core tools for reliable model selection and clean read-only annotations); peripheral lifecycle tools are consolidated and standardized on `snake_case`:

| Tool | Role | Replaces (v0.x) | Read-only |
| --- | --- | --- | --- |
| `host` | `action: "list" \| "connect" \| "close"` — discover hosts & show connection status, explicit connect/reconnect with `user`/`port`, or close | `ssh_discover`, `ssh_connect`, `ssh_sessions`, `ssh_close` | No |
| `workspace_open` | Open/refresh a project directory (auto-connects host), returning `workspace_id`, Git preview, entry files, root `AGENTS.md`, and skill catalog | `ssh_workspace_open` | Yes |
| `skill_read` | Read a project skill (`target: "ws_..."`) or, when `profile` is enabled, a personal skill (omit `target`) and its bundled text resources | `ssh_skill_read` | Yes |
| `bash` | Run non-interactive Bash on `target`; short successes return raw output only | `ssh_bash` | No |
| `task` | `action: "output" \| "stop" \| "list"` — inspect/wait, stop, or list Bash and transfer tasks | `ssh_task_output`, `ssh_task_stop`, `ssh_task_list` | No |
| `read_file` | Read numbered text, native raster images, or Jupyter notebooks | `ssh_read_file` | Yes |
| `write_file` | Create or atomically overwrite a UTF-8 text file | `ssh_write_file` | No |
| `edit_file` | Exact unique (or `replace_all`) text replacement with numbered change preview | `ssh_edit_file` | No |
| `transfer` | `direction: "upload" \| "download"` — bounded binary transfers (`local_path` ↔ `remote_path`) with SFTP or single-stage local copy | `ssh_upload`, `ssh_download` | No |

All tools remain strict `z.strictObject` schemas without the JSON Schema `pattern` keyword, return readable text (plus native `image` blocks on `read_file` only), and never expose `structuredContent` or `outputSchema`.

### 4.3 Decoupled Personal Profile Layer

When `profile` is enabled (`true` or configured as an object):

- Managed on the MCP host by `src/workspaces/profile.ts` using the same byte/entry budgets, symlink containment rules, and `skillCatalog` naming rules as project workspaces—independent of whether `local` is `true` or which host the agent connects to first.
- Defaults strictly to `~/.neverssh/AGENTS.md` and `~/.neverssh/skills` unless the user explicitly configures other `profile.rules` or `profile.skills`.
- Delivered **once per session** (or again only when content changes or when `reread_profile: true` / `reread_rules: true` is requested after context compaction):
  - Informational and command calls (`host`, `workspace_open`, `bash`) attach undelivered/changed profile rules and skill catalog as a separate text block.
  - File operations (`read_file`, `write_file`, `edit_file`, `transfer`) pause with `PROFILE_RULES_CHANGED` if personal rules exist and have not yet been delivered (or changed), matching workspace rule gating.
- Personal skills are read via `skill_read({ skill_name })` with no `target`, regardless of whether the agent is operating on `local` or a remote server.

### 4.4 First-Class `local` Host Parity

- `local` uses the exact same Python worker protocol as remote SSH hosts, guaranteeing identical file, revision, workspace, and Bash process-group behavior without maintaining a duplicate execution engine.
- Worker startup (`src/ssh/local.ts`) prefers a local `python3` (>= 3.8) directly and falls back to `uv run --no-project --no-config --offline --no-python-downloads --python >=3.8 python` when system `python3` is missing or too old.
- `transfer` on `local` stages directly into the destination directory with a single pass of streaming + SHA-256 verification instead of copying twice through `/tmp`, while preserving `localTransferRoots`, `overwrite`, `expected_sha256`, and atomic commit locks.
- Worker protocol operations (`src/remote/worker.py`, `src/remote/workspace.py`) are identical across all three transports.

### 4.5 External process transport

The optional `targets` object maps aliases to `{ "type": "process", "command": "...", "args": [...] }`. Treat this configuration like executable code. NeverSSH starts the configured command under the MCP host account, with inherited environment and the account's home as working directory. Paths with a slash resolve from the config directory and support `~/`. Bare names use PATH. Arguments default to an empty array and pass literally without shell parsing, interpolation or extra positional arguments.

By default the configuration key `gpu` yields the fixed address `process/gpu`. The slash is outside the SSH host grammar, so a bare name such as `gpu` keeps its original SSH routing even before discovery or when matched by a wildcard. Listing fixed targets never launches them. An unknown address containing a slash fails without consulting SSH.

Process aliases are normalized to lowercase. Case collisions, `local` and handle-shaped keys are invalid. Host-only access rules match the full address, e.g. `process/gpu` or `process/*`. SSH user and port rules do not match it. An adapter owns authorization for the final destination.

1. NeverSSH sets `NEVERSSH_WORKER_BOOTSTRAP` to the Python code for the current build. Start the destination's isolated, unbuffered Python interpreter with `-I -B -u -c` and this **single argument**. Keep credentials on the client. Use a dedicated session.
2. Forward stdin to the worker and worker stdout to stdout as ordered UTF-8 JSON lines. Preserve record boundaries across arbitrary chunks. Disable terminal echo and translations, strip startup prompts and send only sanitized diagnostics to stderr. The existing client drives bootstrap, cache repair, protocol negotiation and multiplexing.
3. On shutdown, deliver the worker's final acknowledgement and exit promptly. Clean up the session on EOF, cancellation and transport loss. Do not reconnect or replay messages in the adapter. An unexpected loss requires explicit reconnect after publication.

Process targets use remote file and workspace semantics. `transfer` requires a separate data path and is unsupported for this transport.

#### Bundled Inspire provider

`--inspire ACCOUNT` creates one in-memory discovery provider. An existing `targets.inspire` conflicts explicitly. The [adapter](../adapters/inspire/README.md) lives in its own source tree. The build embeds a compressed Python application in the JS bundle. The CLI runs it from a private temporary directory with the interpreter of the installed Inspire CLI, preserving the virtual environment and the account's existing login. The SDK stays on the MCP host. Other providers retain the same process contract.

#### Optional discovery protocol

Set `"discover": true` on a process target to expose a collection at `<alias>/<name>`. The configuration key supplies the namespace, e.g. `inspire/h100`. The prefix `process/` is reserved for fixed targets. A host list or a hostless `doctor` runs each opted-in program with the configured arguments, `NEVERSSH_DISCOVER=1`, closed stdin and no `NEVERSSH_TARGET` or `NEVERSSH_WORKER_BOOTSTRAP`. Query the inventory without starting workers, modifying resources or prompting for login. Print one UTF-8 JSON document to stdout and exit with status zero.

```json
{
  "hosts": [
    { "id": "machine-78", "name": "build-01", "label": "Workspace A / build", "ref": "resource-123" }
  ],
  "incomplete": false
}
```

- Use a stable ID of 1–128 ASCII letters, digits, underscores, dots or hyphens, starting with a letter, digit or underscore. IDs are unique ignoring case. NeverSSH keys worker reuse and lost connections by provider and ID.
- The optional `name` supplies the short public name (up to 96 characters, Unicode letters and numbers, underscores, dots or hyphens, starting with a letter, digit or underscore). It defaults to the ID. Names are lowercased within each provider. All colliding names receive a deterministic four-hex suffix that grows if needed to avoid other addresses, including real names. An unsuffixed ambiguous name fails with `AMBIGUOUS_TARGET`.
- Optional `label` is single-line display text (up to 256 characters). Optional `ref` is an opaque string (up to 4096 characters) used only by the adapter. Keep credentials out of all fields. The host list and doctor expose only the address and label. Unknown fields, invalid entries and duplicate IDs invalidate the inventory.
- Return `{"hosts":[]}` for an empty inventory. Set `incomplete` to true if only some resources could be listed. Failures produce warnings alongside other providers and SSH. NeverSSH discards discovery stderr and malformed output. Each scan has a 15-second deadline and a 2 MiB stdout limit. Up to eight adapters may advertise a total of 4096 hosts.
- On a cold connection NeverSSH applies host access rules to the full address, refreshes only the requested provider and requires a matching entry. The worker invocation receives `NEVERSSH_TARGET` containing the entry's `ref` or, if omitted, its original `id`, plus the usual bootstrap. There is no discovery flag during worker startup. Neither the caller nor the inventory controls the executable or argv. Recheck the selected resource's identity, authorization and readiness before opening its terminal.
- Overlapping requests share an in-flight scan. Only the name-to-ID mapping is retained in memory. A change of identity between listing and cold connection raises `TARGET_CHANGED` until the client refreshes the list. Names may be reused after refresh or in a new session. Refreshing the list never closes or rebinds a connection. Existing or lost connections remain visible by handle even after the address leaves the inventory.

---

### 4.6 System proxy routing

The launcher resolves download proxies before a bundle is available. The runtime separately supplies proxy settings to the built-in adapter and resolves SSH routes after OpenSSH expands aliases. Active OpenSSH routes win. Otherwise the master uses a constant ProxyCommand that invokes the same bundle for HTTP CONNECT or SOCKS5, passing routing data through the child environment. Worker and SFTP clients reuse the master and fail closed if its socket disappears. See [proxy precedence and bypasses](../skills/neverssh/references/installation.md#system-proxies).

## 5. Context Budget Principles

When modifying tools, schemas, formatters, or skills, follow these rules:

- **Say each rule once in the right layer**: Cross-tool mental model in MCP `instructions`; single-sentence field intent in schemas; workflow guidance for native-skill agents in `skills/neverssh/SKILL.md`; exhaustive specification in `docs/interfaces.md`.
- **Keep successful outputs quiet**: Short `bash` commands emit only program output; `workspace_open` omits redundant `Context paths` and renders `Project entry files` relative to the root; repeated boilerplate disclaimers belong in `instructions`, not every response.
- **Keep errors actionable**: Always include stable `Error: CODE` plus the exact next step (e.g., byte size + line count on >256 KiB reads; reconnect command on `CONNECTION_LOST`).

---

## 6. Module Boundaries

| Module | Responsibility |
| --- | --- |
| `src/index.ts`, `src/runtime.ts`, `src/config.ts` | CLI parsing (`--local`, `--profile`, `--standalone`, `--no-destructive-hints`), `~/.neverssh/config.json` loading, shared runtime state |
| `src/mcp/contracts.ts`, `src/mcp/server.ts`, `src/mcp/operation-text.ts`, `src/mcp/read-result.ts` | All 9 tool schemas, target resolution, rule/profile gating, and readable MCP formatting |
| `src/ssh/transport.ts`, `src/ssh/local.ts`, `src/ssh/openssh.ts`, `src/ssh/process.ts`, `src/ssh/worker-client.ts` | Worker lifecycle, lazy connect, lost-host tracking, OpenSSH args, process groups and multiplexed worker I/O |
| `src/ssh/targets.ts`, `src/ssh/discovery.ts`, `src/ssh/adapter-discovery.ts` | Address resolution, host inventories, shared scans and live adapter membership checks |
| `src/workspaces/manager.ts`, `src/workspaces/rules.ts`, `src/workspaces/skills.ts`, `src/workspaces/profile.ts`, `src/workspaces/directory.ts`, `src/workspaces/text.ts` | Project workspaces, server-side rule display history, shared skill catalog/reading, host-level personal profile, bounded directory scanning, and context rendering |
| `src/tasks/manager.ts`, `src/tasks/text.ts`, `src/tasks/file-view.ts`, `src/tasks/simple-command.ts`, `src/tasks/preview.ts` | Bash task lifecycle, bounded previews, single-file Bash view recognition, and task formatting |
| `src/files/revisions.ts`, `src/files/transfers.ts`, `src/files/transfer-tasks.ts`, `src/files/staging.ts`, `src/files/transfer-io.ts` | File revision tracking, SFTP and single-stage local transfers, and background transfer tasks |
| `src/remote/*.py`, `src/remote/bundle.ts` | Python 3.8+ stdlib-only worker, helper pool, file ops, workspace inspection, archive store, and content-addressed bundle |
