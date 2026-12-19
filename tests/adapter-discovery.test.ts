/** Exercise live process inventories with a real stdio adapter, without platform credentials. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { configSchema, MAX_DISCOVERY_ADAPTERS } from "../src/config";
import { createServer } from "../src/mcp/server";
import { Runtime } from "../src/runtime";

let root: string;
let runtime: Runtime;
let client: Client;
const inventory = (content: string) => writeFile(join(root, "inventory"), content);
const sample = JSON.stringify({ hosts: [
  { id: "Box", label: "训练空间 / box", ref: "private $(echo ignored)" },
  { id: "Other" }, { id: "blocked", label: "not visible" },
] });

beforeEach(async () => {
  root = await realpath(await mkdtemp("/tmp/neverssh-inventory-test-"));
  const sshConfig = join(root, "ssh_config");
  await writeFile(sshConfig, "Host fleet\n  HostName example.invalid\n");
  await inventory(sample);
  const command = join(root, "adapter");
  await writeFile(command, `#!/bin/sh
set -eu
export HOME="$1"
if [ "\${NEVERSSH_DISCOVER:-}" = 1 ]; then
  test -z "\${NEVERSSH_WORKER_BOOTSTRAP:-}\${NEVERSSH_TARGET:-}"
  echo $$ >> "$HOME/scans"
  if [ -f "$HOME/block" ]; then exec sleep 60; fi
  if [ -f "$HOME/slow" ]; then sleep 0.2; fi
  echo 'sensitive diagnostic' >&2
  exec cat "$HOME/inventory"
fi
test -z "\${NEVERSSH_DISCOVER:-}"
printf '%s\\n' "$NEVERSSH_TARGET" >> "$HOME/starts"
unset NEVERSSH_TARGET
exec uv --quiet run --offline --no-project --no-config --python "$2" python -I -B -u -c "$NEVERSSH_WORKER_BOOTSTRAP"
`, { mode: 0o700 });
  runtime = new Runtime(configSchema.parse({
    sshConfig, local: true, allow: ["fleet", "local", "fleet/*", "process/fixed"],
    deny: ["fleet/blocked"],
    targets: {
      Fleet: { type: "process", command, args: [root, Bun.which("python3")], discover: true },
      fixed: { type: "process", command: "absent-static-adapter" },
    },
  }));
  client = new Client({ name: "inventory-test", version: "1" });
  const [caller, server] = InMemoryTransport.createLinkedPair();
  await createServer(runtime).connect(server);
  await client.connect(caller);
});

afterEach(async () => {
  try { await client.close(); await runtime.close(); }
  finally { await rm(root, { recursive: true, force: true }); }
});

async function list() {
  const result = await client.callTool({ name: "host", arguments: {} });
  expect(result.isError).toBeFalsy();
  return result.content.map(item => item.type === "text" ? item.text : "").join("\n");
}

test("provider configuration accepts only explicit discovery and bounded namespaces", () => {
  const spec = { type: "process", command: "adapter", discover: true };
  const many = Object.fromEntries(Array.from({ length: MAX_DISCOVERY_ADAPTERS + 1 }, (_, i) => [`p${i}`, spec]));
  for (const targets of [many, { Process: spec }, { ["a".repeat(127)]: spec }, { lab: { ...spec, discover: "true" } }]) {
    expect(configSchema.safeParse({ targets }).success).toBe(false);
  }
});

test("each list refreshes the inventory, keeps SSH, static and local, and hides private fields", async () => {
  expect((await list()).split("\n").sort()).toEqual([
    "fleet", "fleet/box  训练空间 / box", "fleet/other", "local", "process/fixed",
  ]);
  expect(await Bun.file(join(root, "starts")).exists()).toBe(false);
  expect(JSON.stringify(await runtime.discovery.discover())).not.toContain("private");
  await inventory('{"hosts":[{"id":"next"}],"incomplete":true}');
  const partial = await list();
  expect(partial).toContain("fleet/next");
  expect(partial).toContain("Partial inventory");
  expect(partial).not.toContain("/box");
  await inventory('{"hosts":[]}');
  expect(await list()).toBe("fleet\nlocal\nprocess/fixed");
  await expect(runtime.ssh.resolveConnection("fleet/next")).rejects.toMatchObject({ code: "INVALID_PROCESS_TARGET" });
  expect(await Bun.file(join(root, "starts")).exists()).toBe(false);
});

test("direct connect checks policy before scans, requires live membership and isolates sibling workers", async () => {
  await expect(runtime.ssh.resolveConnection("FLEET/blocked")).rejects.toMatchObject({ code: "TARGET_DENIED" });
  for (const host of ["process/fleet", "fixed/box", "unconfigured/box"]) {
    await expect(runtime.ssh.resolveConnection(host)).rejects.toMatchObject({ code: "INVALID_PROCESS_TARGET" });
  }
  await expect(runtime.ssh.connect({ host: "fleet/box", user: "other" })).rejects.toMatchObject({ code: "INVALID_PROCESS_TARGET" });
  expect(await Bun.file(join(root, "scans")).exists()).toBe(false);
  await expect(runtime.ssh.resolveConnection("fleet/unknown")).rejects.toMatchObject({ code: "INVALID_PROCESS_TARGET" });
  const first = await runtime.ssh.resolveConnection("fleet/BOX");
  const second = await runtime.ssh.resolveConnection("fleet/other");
  expect(first).not.toBe(second);
  expect(await runtime.ssh.resolveConnection("fleet/box")).toBe(first);
  expect(await readFile(join(root, "starts"), "utf8")).toBe("private $(echo ignored)\nOther\n");
  expect(await list()).toContain(`fleet/box  connected  ${first}  训练空间 / box`);
  await inventory('{"hosts":[]}');
  expect(await list()).toContain(`${first}  connected  fleet/BOX`);
  await runtime.closeConnection(first);
  await expect(runtime.ssh.resolveConnection("fleet/box")).rejects.toMatchObject({ code: "INVALID_PROCESS_TARGET" });
  expect(runtime.ssh.isReady(second)).toBe(true);
}, 12000);

test("only duplicate names gain suffixes and live connections follow the resource through renaming", async () => {
  const a = { id: "opaque-a", name: "H100", label: "A", ref: "first" };
  const b = { id: "opaque-b", name: "h100", label: "B", ref: "second" };
  const c = { id: "opaque-c", name: "训练", label: "C", ref: "third" };
  await inventory(JSON.stringify({ hosts: [a, c] }));
  expect(await list()).toContain("fleet/h100  A");
  const first = await runtime.ssh.resolveConnection("fleet/h100");

  await inventory(JSON.stringify({ hosts: [b, c, a] }));
  const hosts = (await runtime.discovery.discover()).servers;
  const nameA = hosts.find(host => host.label === "A")!.host;
  const nameB = hosts.find(host => host.label === "B")!.host;
  expect(nameA).toMatch(/^fleet\/h100-[a-f0-9]{4}$/);
  expect(nameB).toMatch(/^fleet\/h100-[a-f0-9]{4}$/);
  expect(nameA).not.toBe(nameB);
  expect(hosts).toContainEqual({ host: "fleet/训练", label: "C" });
  await expect(runtime.ssh.resolveConnection("fleet/h100")).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
  expect(await runtime.ssh.resolveConnection(nameA)).toBe(first);
  expect(runtime.ssh.resolveExistingConnection(nameA)).toBe(first);
  const second = await runtime.ssh.resolveConnection(nameB);
  expect(second).not.toBe(first);
  await inventory(JSON.stringify({ hosts: [a, b, c] }));
  expect((await runtime.discovery.discover()).servers).toEqual(hosts);
  expect(await list()).toContain(`${nameB}  connected  ${second}`);

  // A real name that looks like a suffix takes priority over generated names.
  await inventory(JSON.stringify({ hosts: [a, b, { ...c, name: nameA.split("/")[1] }] }));
  const collision = (await runtime.discovery.discover()).servers;
  expect(collision).toContainEqual({ host: nameA, label: "C" });
  expect(collision.find(host => host.label === "A")!.host).toMatch(/^fleet\/h100-[a-f0-9]{6}$/);
  expect(await runtime.ssh.resolveConnection(nameA)).not.toBe(first);

  await inventory(JSON.stringify({ hosts: [b] }));
  expect(await list()).toContain(`fleet/h100  connected  ${second}`);
  expect(await runtime.ssh.resolveConnection("fleet/h100")).toBe(second);
  expect(await readFile(join(root, "starts"), "utf8")).toBe("first\nsecond\nthird\n");
}, 15000);

test("a new short spelling cannot silently reconnect a lost resource", async () => {
  const gpu = { id: "gpu-1", name: "h100" };
  await inventory(JSON.stringify({ hosts: [gpu, { id: "gpu-2", name: "h100" }] }));
  const names = (await runtime.discovery.discover()).servers.filter(row => row.host.startsWith("fleet/h100-"));
  const id = await runtime.ssh.resolveConnection(names[0]!.host);
  const key = (await readFile(join(root, "starts"), "utf8")).trim();
  runtime.ssh.get(id).worker.disconnect("Test transport loss");
  await runtime.closeConnection(id);
  await inventory(JSON.stringify({ hosts: [{ id: key, name: "h100" }] }));
  await expect(runtime.ssh.resolveConnection("fleet/h100")).rejects.toMatchObject({ code: "CONNECTION_LOST" });
  expect(await readFile(join(root, "starts"), "utf8")).toBe(key + "\n");
  expect((await runtime.ssh.connect({ host: "fleet/h100" })).connection_id).not.toBe(id);
});

test("a same-name replacement between listing and connection requires a new list", async () => {
  await inventory('{"hosts":[{"name":"h100","id":"before"}]}');
  expect(await list()).toContain("fleet/h100");
  await inventory('{"hosts":[{"name":"h100","id":"after"}]}');
  await expect(runtime.ssh.resolveConnection("fleet/h100")).rejects.toMatchObject({ code: "TARGET_CHANGED" });
  expect(await Bun.file(join(root, "starts")).exists()).toBe(false);
  expect(await list()).toContain("fleet/h100");
  await runtime.ssh.resolveConnection("fleet/h100");
  expect(await readFile(join(root, "starts"), "utf8")).toBe("after\n");
});

test("failed scans cannot inject commands, leak raw output, or remove unaffected hosts", async () => {
  for (const bad of [
    "secret-not-json", '{"hosts":[{"id":"one","command":"secret"}]}',
    '{"hosts":[{"id":"a"},{"id":"A"}]}', '{"hosts":[{"id":"x/y"}]}',
    JSON.stringify({ hosts: [{ id: "box", label: "line\nsecret" }] }), "x".repeat(2 * 1024 * 1024 + 1),
  ]) {
    await inventory(bad);
    const result = await list();
    expect(result).toStartWith("fleet\nlocal\nprocess/fixed\nWarning: fleet");
    expect(result).not.toContain("secret");
    expect(result).not.toContain("sensitive");
  }
  await rm(join(root, "adapter"));
  expect(await list()).toContain("fleet\nlocal\nprocess/fixed\nWarning: fleet");
  expect(await Bun.file(join(root, "starts")).exists()).toBe(false);
});

test("overlapping scans share a process and one cancelled caller does not cancel the other", async () => {
  await writeFile(join(root, "slow"), "");
  const controller = new AbortController();
  const first = runtime.discovery.discover(controller.signal);
  const second = runtime.discovery.discover();
  await delay(75);
  controller.abort();
  await expect(first).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
  expect((await second).servers.some(entry => entry.host === "fleet/box")).toBe(true);
  expect((await readFile(join(root, "scans"), "utf8")).trim().split("\n")).toHaveLength(1);
});

test("shutdown cancels discovery and reaps a blocked adapter", async () => {
  await writeFile(join(root, "block"), "");
  const pending = runtime.discovery.discover().catch((error: unknown) => error);
  const scans = join(root, "scans");
  for (let i = 0; i < 100 && !(await Bun.file(scans).exists()); i++) await delay(10);
  const pid = Number(await readFile(scans, "utf8"));
  expect(pid).toBeGreaterThan(1);
  await runtime.close();
  expect(await pending).toMatchObject({ code: "OPERATION_CANCELLED" });
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); }
    catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
      return;
    }
    await delay(10);
  }
  throw new Error("Discovery process survived shutdown");
});
