/** Exercise process adapters and an isolated OpenSSH server through the same MCP client. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { configSchema, hostField, loadConfig } from "../src/config";
import { createServer } from "../src/mcp/server";
import { Runtime } from "../src/runtime";
import { SshFixture } from "./fixture";

let root: string;
let runtime: Runtime;
let client: Client;
const sentinel = "$(printf unexpected) * $HOME ' 中文";

beforeEach(async () => {
  root = await realpath(await mkdtemp("/tmp/neverssh-adapter-"));
  await mkdir(join(root, "project"));
  await writeFile(join(root, "ssh_config"), "Host Lab\n  HostName example.invalid\n");
  await writeFile(join(root, "test adapter"), `#!/bin/sh
set -eu
export HOME="$1"
printf '%s\\n' "$2" >> "$HOME/starts"
echo $$ > "$HOME/pid"
exec uv --quiet run --offline --no-project --no-config --python "$3" python -I -B -u -c "$NEVERSSH_WORKER_BOOTSTRAP"
`, { mode: 0o700 });
  const spec = { type: "process", command: "./test adapter", args: [root, sentinel, Bun.which("python3")] };
  await writeFile(join(root, "config.json"), JSON.stringify({
    sshConfig: "./ssh_config",
    allow: ["lab", "fixture", "process/lab", "process/blocked", { host: "process/scoped", user: "*" }],
    deny: ["process/blocked"],
    targets: { Lab: spec, blocked: spec, scoped: spec },
  }));
  runtime = new Runtime(await loadConfig(join(root, "config.json")));
  client = new Client({ name: "process-test", version: "1" });
  const [caller, server] = InMemoryTransport.createLinkedPair();
  await createServer(runtime).connect(server);
  await client.connect(caller);
});

afterEach(async () => {
  try { await client.close(); await runtime.close(); }
  finally { await rm(root, { recursive: true, force: true }); }
});

async function call(name: string, args: Record<string, unknown>, error = false) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content.map(item => item.type === "text" ? item.text : "").join("\n");
  expect(Boolean(result.isError), text).toBe(error);
  return text;
}

test("only valid, non-conflicting process aliases and literal arguments are accepted", () => {
  const spec = { type: "process", command: "adapter" };
  expect(configSchema.parse({ targets: { abc: spec } }).targets.abc?.args).toEqual([]);
  for (const targets of [
    { "bad alias": spec }, { "process/lab": spec }, { ["__proto__"]: spec }, { ["a".repeat(248)]: spec },
    { local: spec }, { conn_0123abcd: spec }, { ws_1234abcd: spec },
    { task_1234ABCD: spec }, { Dev: spec, dev: spec }, { abc: { command: "adapter" } },
    { abc: { ...spec, command: " " } }, { abc: { ...spec, args: ["bad\0arg"] } },
    { abc: { ...spec, shell: true } }, { abc: { ...spec, password: "unused" } },
  ]) expect(configSchema.safeParse({ targets }).success).toBe(false);
  expect(hostField.safeParse("process/" + "a".repeat(247)).success).toBe(true);
  for (const host of ["inspire/h100", "inspire/训练", "inspire/h100-a73b"]) {
    expect(hostField.safeParse(host).success, host).toBe(true);
  }
  for (const host of ["process/", "process/../lab", "process/x/y", "process/-o", "other/..", "/lab", "x/a/b"]) {
    expect(hostField.safeParse(host).success, host).toBe(false);
  }
});

test("discovery and access checks run before launch, without SSH fallback or argv overrides", async () => {
  expect(await call("host", {})).toBe("Lab\nprocess/lab");
  for (const target of ["process/blocked", "process/SCOPED"]) {
    expect(await call("bash", { target, command: "true" }, true)).toContain("TARGET_DENIED");
  }
  for (const override of [{ user: "other" }, { port: 23 }]) {
    expect(await call("host", { action: "connect", target: "process/LAB", ...override }, true)).toContain("INVALID_PROCESS_TARGET");
  }
  expect(await call("host", { action: "connect", target: "process/missing" }, true)).toContain("INVALID_PROCESS_TARGET");
  expect(await Bun.file(join(root, "starts")).exists()).toBe(false);
});

test("SSH retains the bare alias and its session when a same-named adapter connects and closes", async () => {
  const ssh = new SshFixture();
  try {
    await ssh.start();
    await writeFile(join(root, "ssh_config"), [
      `Include "${ssh.config.sshConfig}"`, "Host Lab", "  HostName 127.0.0.1",
      `  Port ${ssh.port}`, "  User fixture", "",
    ].join("\n"));
    const home = (target: string) => call("bash", { target, command: 'printf %s "$HOME"' });
    // Direct access before inventory reads must route exactly like host list.
    expect(await home("Lab")).toBe(ssh.workspace);
    expect(await Bun.file(join(root, "starts")).exists()).toBe(false);
    expect(await home("process/LAB")).toBe(root);
    const hosts = await call("host", {});
    expect(hosts.split("\n")).toContain("fixture");
    expect(hosts).toContain("Lab  connected  conn_");
    expect(hosts).toContain("process/lab  connected  conn_");
    expect(runtime.ssh.sessions().sessions).toHaveLength(2);
    await call("host", { action: "close", target: "process/lab" });
    expect(await home("lab")).toBe(ssh.workspace);
    expect(ssh.workerStarts).toBe(1);
    expect(await call("host", { action: "close", target: "Lab" })).toContain("remote cleanup confirmed");
  } finally { await ssh.close(); }
}, 15000);

test("one adapter multiplexes real remote workspaces, revision gates and tasks with no transfer", async () => {
  const [first, second] = await Promise.all(["process/lab", "process/LAB"].map(host => runtime.ssh.resolveConnection(host)));
  expect(first).toBe(second);
  expect(await readFile(join(root, "starts"), "utf8")).toBe(sentinel + "\n");
  expect(await call("host", {})).toContain(`process/lab  connected  ${first}`);
  expect(await call("host", { action: "connect", target: "process/lab" })).toBe(`Connected: process/lab (${first})`);
  const opened = await call("workspace_open", { target: "process/lab", path: "project" });
  expect(opened).toContain("Remote root:");
  const target = opened.match(/ws_[a-f0-9]{8}/)![0]!;
  const file = { target, file_path: "sample" };
  await writeFile(join(root, "project", "sample"), "before");
  const edit = { ...file, old_string: "before", new_string: "after" };
  expect(await call("edit_file", edit, true)).toContain("read");
  expect(await call("read_file", file)).toContain("before");
  await call("edit_file", edit);
  expect(await call("bash", { target, command: "cat sample" })).toBe("after");
  const task = await call("bash", { target, command: "printf ready", run_in_background: true });
  const task_id = task.match(/task_[a-f0-9]{8}/)![0]!;
  expect(await call("task", { task_id, action: "output", wait_seconds: -1 })).toContain("ready");
  for (const direction of ["upload", "download"]) {
    expect(await call("transfer", {
      target, direction, local_path: join(root, "does-not-exist"), remote_path: "sample", wait_seconds: 0,
    }, true)).toContain("TRANSFER_UNSUPPORTED");
  }
  expect(await call("host", { target: "process/lab", action: "close" })).toContain("remote cleanup confirmed");
  expect(await call("bash", { target: "process/lab", command: "printf again" })).toBe("again");
  expect(await readFile(join(root, "starts"), "utf8")).toBe((sentinel + "\n").repeat(2));
}, 15000);

test("an unexpected process exit requires explicit reconnect, including after close", async () => {
  const id = await runtime.ssh.resolveConnection("process/lab");
  process.kill(Number(await readFile(join(root, "pid"), "utf8")), "SIGTERM");
  for (let i = 0; runtime.ssh.isReady(id) && i < 100; i++) await delay(20);
  expect(await call("host", {})).toContain("lost");
  await runtime.closeConnection(id);
  await expect(runtime.ssh.resolveConnection("process/Lab")).rejects.toMatchObject({ code: "CONNECTION_LOST" });
  expect(await readFile(join(root, "starts"), "utf8")).toBe(sentinel + "\n");
  expect((await runtime.ssh.connect({ host: "process/lab" })).connection_id).not.toBe(id);
}, 10000);

test("a failed or timed-out launch never publishes a connection", async () => {
  await writeFile(join(root, "test adapter"), "#!/bin/sh\necho 'adapter needs login' >&2\nexit 1\n");
  expect(await call("bash", { target: "process/lab", command: "false" }, true)).toContain("adapter needs login");
  await writeFile(join(root, "test adapter"), "#!/bin/sh\nexec sleep 30\n");
  await expect(runtime.ssh.connect({ host: "process/lab" }, 1)).rejects.toMatchObject({ code: "CONNECT_TIMEOUT" });
  expect(runtime.ssh.sessions().sessions).toEqual([]);
  expect(await call("host", {})).toBe("Lab\nprocess/lab");
});

test("cancelled startup reaps even a TERM-resistant adapter", async () => {
  const pidFile = join(root, "resistant.pid");
  await writeFile(join(root, "test adapter"), `#!/bin/sh
trap '' TERM
echo $$ > "$1/resistant.pid"
exec sleep 30
`);
  const interrupted = new AbortController();
  const connecting = runtime.ssh.connect({ host: "process/lab" }, 10, interrupted.signal);
  for (let i = 0; !(await Bun.file(pidFile).exists()) && i < 100; i++) await delay(20);
  const pid = Number(await readFile(pidFile, "utf8"));
  expect(pid).toBeGreaterThan(1);
  interrupted.abort();
  await expect(connecting).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); }
    catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
      return;
    }
    await delay(50);
  }
  throw new Error("Adapter survived cancellation");
}, 10000);
