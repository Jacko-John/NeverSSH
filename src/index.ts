#!/usr/bin/env bun
/** CLI entry point: stdio MCP by default, or an explicit connection diagnostic. */
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config";
import { createServer } from "./mcp/server";
import { Runtime } from "./runtime";
import { SERVER_VERSION } from "./remote/bundle";

/** Parse the intentionally small CLI without forwarding arbitrary flags to SSH. */
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`NeverSSH: MCP tools for development over SSH or on this machine

Usage:
  neverssh [--config FILE] [--enable-local] [--no-destructive-hints]
  neverssh doctor [host] [--config FILE] [--enable-local]

--enable-local           Offer host "local" using the current OS account, uv, Python 3.8+, and Bash.
--no-destructive-hints   Publish destructiveHint=false for every MCP tool.
--config FILE            Load FILE. NEVERSSH_CONFIG also selects a configuration file.
                         The implicit ./neverssh.config.json is optional.
SSH targets use local OpenSSH and remote Python 3.8+.
Without a host, doctor lists candidates without connecting.`);
    return;
  }
  if (argv.length === 1 && argv[0] === "--version") { console.log(SERVER_VERSION); return; }
  let filename = process.env.NEVERSSH_CONFIG ?? "neverssh.config.json";
  let optionalConfig = process.env.NEVERSSH_CONFIG === undefined;
  let enableLocal = false;
  let noDestructiveHints = false;
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!;
    if (value === "--config") {
      if (!argv[index + 1]) throw new Error("--config requires a filename");
      filename = argv[++index]!;
      optionalConfig = false;
    } else if (value === "--enable-local") enableLocal = true;
    else if (value === "--no-destructive-hints") noDestructiveHints = true;
    else if (value.startsWith("-")) throw new Error(`Unknown option: ${value}`);
    else positional.push(value);
  }
  if (positional.length && (positional[0] !== "doctor" || positional.length > 2)) throw new Error("Expected doctor [host], or no command for MCP stdio");
  const runtime = new Runtime(await loadConfig(filename, optionalConfig), { enableLocal, noDestructiveHints });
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

if (import.meta.main) {
  main().catch((error) => { console.error(`NeverSSH: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
}
