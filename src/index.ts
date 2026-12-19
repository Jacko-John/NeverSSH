#!/usr/bin/env node
/** CLI entry point: stdio MCP by default, or an explicit connection diagnostic. */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { defaultConfigPath, loadConfig } from "./config";
import { enableInspire } from "./inspire";
import { runProxyCommand } from "./ssh/proxy-command";
import { createServer } from "./mcp/server";
import { Runtime } from "./runtime";
import { SERVER_VERSION } from "./remote/bundle";

/** Parse the intentionally small CLI without forwarding arbitrary flags to SSH. */
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--internal-ssh-proxy") return runProxyCommand();
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`NeverSSH: MCP tools for SSH, configured process adapters and this machine

Usage:
  neverssh [--inspire ACCOUNT] [--config FILE] [--local] [--profile] [--standalone] [--no-destructive-hints]
  neverssh doctor [host] [--inspire ACCOUNT] [--config FILE] [--local] [--standalone]

--inspire ACCOUNT        Discover your running Notebooks using the local Inspire CLI environment.
--inspire-python PATH    Override the local Python 3.11+ interpreter containing the Inspire SDK.
--inspire-workspace NAME Limit Notebook discovery to one workspace (default: all).
--local                  Expose host "local" using the current OS account, Python 3.8+, and Bash.
--profile                Load personal rules (~/.neverssh/AGENTS.md) and skills (~/.neverssh/skills).
--standalone             Shorthand for --local --profile.
--no-destructive-hints   Publish destructiveHint=false for every MCP tool.
--config FILE            Load FILE (default: ~/.neverssh/config.json if present; NEVERSSH_CONFIG overrides).
SSH targets use local OpenSSH and remote Python 3.8+.
Automatic proxies follow environment and desktop settings. Explicit SSH routes win. Use NO_PROXY for exceptions.
Discovered targets use <adapter>/<name>, e.g. inspire/h100. Fixed targets use process/<alias>. Bare SSH names are unchanged.
Without a host, doctor refreshes configured inventories without connecting to workers.`);
    return;
  }
  if (argv.length === 1 && argv[0] === "--version") { console.log(SERVER_VERSION); return; }
  let filename = process.env.NEVERSSH_CONFIG ?? defaultConfigPath();
  let optionalConfig = process.env.NEVERSSH_CONFIG === undefined;
  let enableLocal = false;
  let enableProfile = false;
  let noDestructiveHints = false;
  const inspire = new Map<string, string>();
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!;
    if (["--inspire", "--inspire-python", "--inspire-workspace"].includes(value)) {
      const argument = argv[++index];
      if (!argument?.trim() || argument.startsWith("-")) throw new Error(`${value} requires a value`);
      if (inspire.has(value)) throw new Error(`Duplicate option: ${value}`);
      inspire.set(value, argument);
    } else if (value === "--config") {
      if (!argv[index + 1]) throw new Error("--config requires a filename");
      filename = argv[++index]!;
      optionalConfig = false;
    } else if (value === "--local") enableLocal = true;
    else if (value === "--profile") enableProfile = true;
    else if (value === "--standalone") { enableLocal = true; enableProfile = true; }
    else if (value === "--no-destructive-hints") noDestructiveHints = true;
    else if (value.startsWith("-")) throw new Error(`Unknown option: ${value}`);
    else positional.push(value);
  }
  if (positional.length && (positional[0] !== "doctor" || positional.length > 2)) throw new Error("Expected doctor [host], or no command for MCP stdio");
  const config = await loadConfig(filename, optionalConfig);
  if (inspire.size) {
    const account = inspire.get("--inspire");
    if (!account) throw new Error("Inspire settings require --inspire ACCOUNT");
    enableInspire(config, account, inspire.get("--inspire-python"), inspire.get("--inspire-workspace"));
  }
  if (enableLocal) config.local = true;
  if (enableProfile) config.profile.enabled = true;
  if (noDestructiveHints) config.destructiveHints = false;
  const runtime = new Runtime(config);
  if (positional[0] === "doctor") {
    try {
      const host = positional[1];
      if (!host) console.log(JSON.stringify(await runtime.discovery.discover(), null, 2));
      else {
        const connection = await runtime.ssh.connect({ host });
        console.log(JSON.stringify({ ...connection, ...await runtime.ssh.run(String(connection.connection_id), "probe") }, null, 2));
      }
    } finally { await runtime.close(); }
    return;
  }
  const transport = new StdioServerTransport();
  const handle = serveStdio(() => createServer(runtime), {
    transport, onerror: (error) => console.error("NeverSSH MCP:", error.message),
  });
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await runtime.close();
    await handle.close();
  };
  // Observe the entry-owned wire, preserving SDK teardown while probe instances come and go.
  const onWireClose = transport.onclose;
  transport.onclose = () => {
    try { onWireClose?.(); }
    finally { void shutdown().catch((error) => console.error(error.message)); }
  };
  for (const event of ["SIGINT", "SIGTERM"] as const) process.once(event, () => { void shutdown().catch((error) => console.error(error.message)); });
}

function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main().catch((error) => { console.error(`NeverSSH: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
}
