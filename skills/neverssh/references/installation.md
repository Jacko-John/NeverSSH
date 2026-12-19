# Installing and configuring NeverSSH

Read this when NeverSSH tools (`host`, `workspace_open`, `bash`, `read_file`, etc.) are missing, the server fails to start, or the user wants NeverSSH set up on a new machine.

## Prerequisites

On macOS or Linux, use the release launcher with `curl` and Node.js 22+ or Bun 1.3+. Only the optional [Inspire integration](#inspire-notebooks) needs an Inspire CLI environment with Python 3.11+ on the MCP host.

Linux targets need Python 3.8+, Bash and a writable home directory. Inspire uses a Jupyter terminal with `stty` and can run the worker directly with `python3`.

### SSH hosts only

For OpenSSH targets, verify the host key and set up non-interactive authentication first. NeverSSH uses `BatchMode=yes` and `StrictHostKeyChecking=yes`. Keep passwords and keys out of tool arguments. SSH transfers also need local `sftp` and a remote SFTP subsystem. Replace `dev-server` with an existing SSH alias.

```sh
ssh -V
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes dev-server true
```

If the last command prompts or fails, fix SSH authentication before configuring the MCP server.

## Install the release launcher

```sh
mkdir -p ~/.local/bin
curl -fsSL https://github.com/Jacko-John/NeverSSH/releases/latest/download/neverssh -o ~/.local/bin/neverssh
chmod +x ~/.local/bin/neverssh
~/.local/bin/neverssh --help
```

The launcher downloads the release asset `neverssh.js` into `${XDG_CACHE_HOME:-$HOME/.cache}/neverssh/<tag>/`. It caches v1.0.0 and later as `neverssh.mjs` and prefers Node.js 22+, with Bun 1.3+ as a fallback. A previously cached v1 `.js` bundle can be reused offline. Cached 0.x releases keep the name `neverssh.js` and run with Bun.

A compatible cached release starts immediately and refreshes in the background for the next launch. On a Node-only machine, the launcher skips 0.x bundles and looks for a cached v1 or later. If the cache has no runnable bundle, startup checks GitHub's latest release and downloads it if compatible.

## Register the MCP server

Set a two-hour tool-call timeout for NeverSSH. When the client exposes a separate idle timeout, allow two hours there too. This gives `task(action="output", wait_seconds=-1)` time to return the final result of a long-running task.

### Claude Code

Substitute the launcher's absolute path in the registration command. The `timeout` field takes milliseconds. For an existing registration, set `"timeout": 7200000` in the server's existing configuration entry. [Claude Code tool-call time limits](https://code.claude.com/docs/en/mcp#time-limits-on-mcp-tool-calls)

```sh
claude mcp add-json neverssh \
  '{"type":"stdio","command":"/absolute/path/to/neverssh","timeout":7200000}' \
  --scope user
```

`--scope user` makes the server available in all projects. Use `--scope project` for a repository, or `--scope local` for the current project only. By default NeverSSH reads `~/.neverssh/config.json` if present; to select a different file, add `"args": ["--config", "/absolute/path/config.json"]`.

To keep long tool calls in the current interactive turn, start the client with automatic backgrounding disabled for that session. [Claude Code backgrounding settings](https://code.claude.com/docs/en/mcp#automatic-backgrounding-of-long-tool-calls)

```sh
CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0 claude
```

### Codex

Add the server to `~/.codex/config.toml`, or update its existing table. Codex measures `tool_timeout_sec` in seconds. [Codex MCP configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)

```toml
[mcp_servers.neverssh]
command = "/absolute/path/to/neverssh"
tool_timeout_sec = 7200
```

### Pi

Add the server to `~/.pi/agent/mcp.json` (or `.pi/mcp.json` in a trusted project), then run `/reload` or `pi mcp list` to verify. Pi measures `timeout` in seconds; passing `7200000` overflows its 32-bit timer (`7200000000` ms) and fails immediately.

```json
{
  "mcpServers": {
    "neverssh": {
      "command": "/Users/you/.local/bin/neverssh",
      "timeout": 7200
    }
  }
}
```

### JSON configuration for other clients

```json
{
  "mcpServers": {
    "neverssh": {
      "command": "/Users/you/.local/bin/neverssh",
      "args": ["--config", "/absolute/path/config.json"]
    }
  }
}
```

Omit `args` when using the default configuration. Use an absolute path in `command` because MCP clients spawn the executable directly. Set the client's tool-call and idle timeouts to two hours using its own settings and units.

GUI clients may have a different PATH. Make sure the launcher can find `node` (>= 22) or `bun`. SSH targets also need `ssh` and access to the user's SSH agent when applicable. If the runtime is unavailable on the GUI PATH, configure the client with an absolute path to Node.js and pass the downloaded release bundle saved as `neverssh.mjs` in `args`.

### From a source checkout (development only)

Source development requires Bun. For an existing release, use the launcher above.

```sh
git clone https://github.com/Jacko-John/NeverSSH.git
cd NeverSSH
bun install --frozen-lockfile
```

For Claude Code, register the source checkout with this configuration.

```json
{
  "mcpServers": {
    "neverssh": {
      "command": "/absolute/path/to/bun",
      "args": ["run", "/absolute/path/to/NeverSSH/src/index.ts"],
      "timeout": 7200000
    }
  }
}
```

Add `--config` and the configuration file path to `args` when needed. For other clients, use the same command and arguments with the two-hour timeout in that client's settings and units (for example, `"timeout": 7200` in Pi or `tool_timeout_sec = 7200` in Codex). Restart or reload the client after any configuration change.

## Verify the server

1. In Claude Code, `claude mcp list` reports `neverssh` as connected. Calling `host({})` returns the allowed hosts and connection status, proving the server started.
2. Calling `bash({target:"<alias>", command:"printf 'ready\\n'"})` connects lazily and returns `ready`.
3. For projects, `workspace_open({target:"<alias>", path:"/srv/app"})` connects lazily and returns `workspace_id`, Git summary, root `AGENTS.md`, and skills.
4. For agents without local file or skill tools, add `"--standalone"` (and `"--no-destructive-hints"` if needed) to `args`.

The first connection is slower: the worker source is installed under the remote `~/.neverssh/builds/<buildId>/`. Later connections reuse that build.

## Optional local configuration

Most users need no configuration file. When present, NeverSSH automatically reads `~/.neverssh/config.json`; `--config <path>` or `NEVERSSH_CONFIG` selects another file (an explicitly selected file must exist).

```json
{
  "local": true,
  "profile": true,
  "destructiveHints": false,
  "deny": ["prod-*"]
}
```

### Core options

- `local` (CLI `--local`, default `false`): exposes `"local"` as a standard host running under the current OS account (prefers system `python3` 3.8+, falls back to offline `uv`).
- `profile` (CLI `--profile`, default `false`): loads personal rules (`~/.neverssh/AGENTS.md`) and personal skills (`~/.neverssh/skills`) once per session on the MCP host, readable across any target via `skill_read({skill_name})`. Set `true` for default paths, or pass `{ "rules": [...], "skills": [...] }` to customize paths (passing an object enables profile automatically; omit either key to keep its default, use `[]` to disable it, or set `"enabled": false` to pause without deleting paths). `--standalone` enables both `local` and `profile`.
- `destructiveHints` (CLI `--no-destructive-hints`, default `true`): set `false` for clients that prompt on every destructive tool hint.
- `allow` and `deny`: host access rules (`deny` wins; omitting `allow` opens all targets; `allow: []` closes everything). Each entry can be a host pattern string (`"prod-*"`, `"local"`) or an object `{ "host": "...", "user": "...", "port": 2222 }`. `host` matching is case-insensitive and `user` matching is case-sensitive; both accept `*` and `?`.

### Inspire Notebooks

The release includes the adapter. Check that `~/.local/bin/neverssh --help` shows `--inspire`. If the launcher used an older cached bundle, let it refresh and start it again.

Use the existing [Inspire CLI](https://pypi.org/project/inspire-skill/) installation with Python 3.11+ on the MCP host. Only if the CLI is missing, install `inspire-skill` in a Python virtual environment with `python -m pip install inspire-skill` or use `uv tool install inspire-skill`. Reuse existing OAuth authorization. When needed, run `inspire login --account sii` with the desired account alias and have the user complete browser authorization.

Append `--inspire` and the account alias to the existing server arguments, then reload the client. For example, in Codex, add this line under `[mcp_servers.neverssh]` if it has no arguments.

```toml
args = ["--inspire", "sii"]
```

Keep other arguments and SSH settings. The CLI option registers the provider in memory only. No extra configuration file is required. If `targets.inspire` already exists, remove or rename only that entry before enabling the built-in provider. Keep any existing `allow` entries and add `"inspire/*"` as needed.

- The server looks for `inspire` on PATH and in `~/.local/bin`. For GUI clients, wrapper scripts and multiple installations, use `--inspire-python /absolute/path/to/venv/bin/python` pointing to a local interpreter with the SDK. NeverSSH does not install packages into it. If `inspire login` is unavailable, select or upgrade to an OAuth-capable CLI.
- `host({})` lists the account's own running Notebooks across accessible workspaces alongside SSH hosts. To narrow the scope, append `--inspire-workspace` and one workspace name. Listing opens no terminals. Check warnings for unavailable or incomplete inventories.
- Standalone diagnostics need the same flags. Use the first command to list hosts, then substitute a listed address in the second command to test one connection.

```sh
~/.local/bin/neverssh --inspire sii doctor
~/.local/bin/neverssh --inspire sii doctor inspire/h100
```

The Notebook needs Bash, stty, Python 3.8+ as `python3` and a writable HOME. JupyterTerminal carries the normal Worker protocol on CPU and GPU Notebooks, including restricted GPUs. Workspace, Bash and file editing work. Binary `transfer` is unsupported.

### System proxies

The launcher uses curl for release lookup and downloads. NeverSSH also detects proxies for Inspire API calls, terminal WebSockets and ordinary SSH. Set environment variables on the MCP host, including in the client environment for GUI launches. Both uppercase and lowercase are supported, with lowercase taking precedence.

- Explicit OpenSSH [`ProxyJump` and `ProxyCommand` routes](https://man.openbsd.org/ssh_config#ProxyCommand) and the SDK's explicit Inspire settings take priority over automatic proxying.
- For HTTPS, automatic selection tries `HTTPS_PROXY`, `ALL_PROXY`, then `HTTP_PROXY`. SSH tries `ALL_PROXY`, `HTTPS_PROXY`, then `HTTP_PROXY`. With no environment proxy, NeverSSH reads the manual macOS system proxy or GNOME settings on Linux. SSH prefers a desktop SOCKS5 proxy, then HTTP CONNECT. SFTP reuses the master connection.
- Set `NO_PROXY` for bypasses, for example `localhost,.example.org,10.0.0.0/8`. SSH matches the effective HostName, including IP subnets and port-specific rules. System exceptions are combined with environment bypasses. `NO_PROXY=*` disables automatic proxying. Explicit per-host or SDK routes remain in effect.
- Use HTTP(S) or SOCKS5 proxy URLs. PAC scripts and WPAD are not evaluated. For other desktops, provide proxy URLs through the environment. A failed proxy connection does not trigger direct retry. Keep proxy credentials out of MCP arguments and logs.
- Update the launcher script itself when upgrading from a version without desktop proxy discovery. The initial manual curl download uses the shell's [proxy settings](https://everything.curl.dev/usingcurl/proxies/env.html).

### External process targets

Keep third-party adapters under `targets` in `~/.neverssh/config.json`. Only configure trusted programs. Commands run as the MCP host account. Paths containing a slash resolve relative to the configuration file or from `~/`. Bare names use PATH. Access rules match the full address without user or port.

```json
{
  "targets": {
    "lab": { "type": "process", "command": "/opt/tools/lab-adapter", "discover": true }
  }
}
```

This example exposes `lab/<name>` from the adapter's inventory. Omit `discover` for a fixed `process/lab` target. See the [process contract](https://github.com/Jacko-John/NeverSSH/blob/main/docs/design.md#45-external-process-transport).

### Advanced options

All advanced fields are optional and default to safe limits. Size fields accept either integer bytes or readable strings (`"4MB"`, `"64GB"`, `"512KiB"`):

- `sshConfig`: alternate OpenSSH config file (supports `~/` and config-relative paths).
- `localTransferRoots` (default `[]`): omitted or `[]` allows any absolute `local_path` on the MCP host; a nonempty list restricts canonical local transfer paths (including through symlinks) to those existing directories.
- `compression` (default `true`): enables OpenSSH `Compression=yes` for worker and SFTP traffic.
- `maxFileBytes` (default `"4MB"`, max `"8MB"`): limit for `read_file`/`write_file`/`edit_file`.
- `maxTransferBytes` (default `"64GB"`): per-file limit for `transfer`.
- `transferTimeoutSeconds` (default `3600`, max `86400`): timeout per transfer/verification stage.
- `maxTaskOutputBytes` (default `"64MB"`) and `maxArchiveBytes` (default `"1GB"`): per-task and per-account log archive budgets.

Restart the MCP server or session after changing configuration.

## Diagnose without an agent

```sh
~/.local/bin/neverssh doctor
~/.local/bin/neverssh doctor dev-server
```

Without a host, the command lists candidates. With a host, it opens a temporary connection and reports the remote Python version, platform, Bash path, and home filesystem type, then cleans up. It uses the same access rules and SSH configuration as the MCP server, which makes it useful for separating local configuration problems from remote environment problems.

## Troubleshooting

| Symptom | Likely cause | Action |
| --- | --- | --- |
| `ENOENT ... '~/.local/bin/neverssh'` | Literal `~` in the MCP configuration | Use the absolute path |
| `MCP request timed out after 7200000000ms` or `TimeoutOverflowWarning` | Millisecond timeout (`7200000`) used in Pi (`timeout` takes seconds and overflows a 32-bit JS timer) | Set `"timeout": 7200` in `mcp.json` |
| `requires Node.js >= 22 or Bun >= 1.3` at server start | GUI client `PATH` lacks Node 22+ and Bun | Add Node 22+ or Bun to the client environment, or register an absolute runtime path |
| `SSH_AUTH_FAILED` | Non-interactive authentication fails, or the client has no agent | Test `ssh -o BatchMode=yes <host> true`; fix keys or agent; expose `SSH_AUTH_SOCK` to the client |
| `SSH_HOST_KEY_ERROR` | Host key is missing or changed | Verify the host out of band and record the correct key locally; NeverSSH does not accept relaxed checking |
| `SSH_UNAVAILABLE` | OpenSSH client is missing | Install `ssh` and `sftp`, and make them visible to the client |
| `TARGET_DENIED` | Host `allow` / `deny` rules | Adjust `allow` / `deny`, or connect to an allowed entry |
| `INVALID_PROCESS_TARGET` | Missing process target or SSH overrides | Refresh the list, copy the full process address and omit user and port |
| `TRANSFER_UNSUPPORTED` | A process alias has no SFTP data path | Use workspace file tools for text |
| `RUNTIME_UNSUPPORTED` | Remote Python is older than 3.8 or missing | Install Python 3.8+ on the remote |
| `BUILD_UNAVAILABLE` | Remote home is not writable, or the build cache cannot be installed | Check home permissions and `~/.neverssh/builds` |
| `BUILD_MISMATCH` | Local and remote worker builds differ | Reconnect; if it persists, inspect the affected remote build cache |
| `SFTP_UNAVAILABLE` | SFTP subsystem is disabled | Enable the subsystem, or proceed without transfers |
| `SFTP_TIMEOUT` | Transfer exceeded its time limit | Check the link and adjust `transferTimeoutSeconds` and the client's tool timeout if needed |
| `CONNECT_TIMEOUT` | Slow network or SSH setup | Raise `timeout_seconds` on `host(action="connect")` (1-180) |
| `CONNECTION_BUSY` | 64 connections are registered | Close unused connections |
