/** Control transfer timing without replacing the real OpenSSH/SFTP data path. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bounded, ToolError } from "../src/errors";
import { createServer } from "../src/mcp/server";
import { Runtime } from "../src/runtime";
import { SshFixture } from "./fixture";

const fixture = new SshFixture();
let runtime: Runtime;
let client: Client;
let target: string;

beforeAll(async () => { await fixture.start(); }, 20000);
afterAll(async () => { await fixture.close(); }, 15000);
beforeEach(async () => {
  runtime = new Runtime(fixture.config);
  client = new Client({ name: "transfer-tasks-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await createServer(runtime).connect(remote);
  await client.connect(local);
  const connected = await call("host", { action: "connect", target: "fixture" });
  const match = /(conn_[a-f0-9]{8})/.exec(connected);
  if (!match) throw new Error(connected);
  target = match[1]!;
}, 15000);
afterEach(async () => {
  await client.close();
  await runtime.close();
}, 20000);

async function call(name: string, args: Record<string, unknown> = {}, error = false): Promise<string> {
  const response = await client.callTool({ name, arguments: args }, { timeout: 20000 });
  expect(Boolean(response.isError), JSON.stringify(response.content)).toBe(error);
  expect(response.structuredContent).toBeUndefined();
  expect(response.content.every(part => part.type === "text")).toBe(true);
  return response.content.map(part => part.type === "text" ? part.text : "").join("\n");
}

function taskScope(text: string): { task_id: string } {
  const task_id = /^Task: (task_[a-f0-9]{8})/m.exec(text)?.[1];
  if (!task_id) throw new Error(text);
  return { task_id };
}

/** Pause before or after actual data transfer; an abort still interrupts the owning job. */
function holdSftp(command: "put" | "get", after = false) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = runtime.ssh.sftp.bind(runtime.ssh);
  const hook = spyOn(runtime.ssh, "sftp").mockImplementation(async (...args) => {
    if (!args[1].some(line => line.startsWith(command + " "))) return original(...args);
    if (after) await original(...args);
    entered.resolve();
    await bounded(release.promise, 15000, "TEST_GATE_TIMEOUT", "Transfer gate timed out", args[2]);
    if (!after) await original(...args);
  });
  return { entered: entered.promise, release: release.resolve, restore: () => { release.resolve(); hook.mockRestore(); } };
}

test("workspace task lists retain the originating project for commands and transfers", async () => {
  async function openProject(name: string): Promise<string> {
    const path = join(fixture.workspace, name);
    await mkdir(path);
    const opened = await call("workspace_open", { target, path });
    const id = /^Workspace: (ws_[a-f0-9]{8})$/m.exec(opened)?.[1];
    if (!id) throw new Error(opened);
    return id;
  }
  const commands = await openProject("commands");
  const downloads = await openProject("downloads");
  await writeFile(join(fixture.workspace, "downloads", "sample"), "sample");
  const gate = holdSftp("get");
  try {
    const command = taskScope(await call("bash", { target: commands, command: "sleep 20", run_in_background: true }));
    const transfer = taskScope(await call("transfer", { target: downloads, direction: "download", remote_path: "sample",
      local_path: join(fixture.transfers, "workspace-sample"), wait_seconds: 0 }));
    await gate.entered;
    const list = (scope: string) => call("task", { action: "list", target: scope });
    const first = await list(commands);
    const second = await list(downloads);
    const all = await list(target);
    expect(first).toContain(command.task_id);
    expect(first).not.toContain(transfer.task_id);
    expect(second).toContain(transfer.task_id);
    expect(second).not.toContain(command.task_id);
    expect(all).toContain(command.task_id);
    expect(all).toContain(transfer.task_id);
    await call("task", { action: "stop", ...command });
  } finally { gate.restore(); }
}, 20000);

test("a timed download hands off its task, leaves other tools usable, and retains a repeatable result", async () => {
  const remote_path = join(fixture.workspace, "async-download");
  const local_path = join(fixture.transfers, "async-received");
  const data = Buffer.alloc(512 * 1024, 7);
  await writeFile(remote_path, data);
  const gate = holdSftp("get");
  try {
    const task = taskScope(await call("transfer", { target, direction: "download", remote_path, local_path, wait_seconds: 0.01 }));
    await gate.entered;
    expect(await call("task", { action: "list", target })).toContain(task.task_id);
    expect(await call("task", { action: "output", ...task, wait_seconds: 0 })).toContain("(transferring)");
    expect(await call("bash", { target, command: "printf ready" })).toBe("ready");
    expect(await stat(local_path).catch(() => null)).toBeNull();
    gate.release();
    const result = await call("task", { action: "output", ...task, wait_seconds: -1 });
    expect(result).toContain("(completed)");
    expect(result).toContain("Downloaded");
    expect(await readFile(local_path)).toEqual(data);
    expect(await call("task", { action: "output", ...task, wait_seconds: 0 })).toBe(result);
    expect(await call("task", { action: "list", target })).not.toContain(task.task_id);
  } finally { gate.restore(); }
}, 20000);

test("an upload reports staged progress, is not committed at 100%, and survives query cancellation", async () => {
  const local_path = join(fixture.transfers, "async-upload");
  const remote_path = join(fixture.workspace, "async-upload");
  await writeFile(local_path, "new content");
  await writeFile(remote_path, "old content");
  const gate = holdSftp("put", true);
  const controller = new AbortController();
  try {
    const task = taskScope(await call("transfer", { target, direction: "upload", local_path, remote_path, overwrite: true, wait_seconds: 0 }));
    await gate.entered;
    const progress = await call("task", { action: "output", ...task, wait_seconds: 0 });
    expect(progress).toContain("(transferring)");
    expect(progress).toContain("Progress (approximate): 11 bytes / 11 bytes (100.0%)");
    expect(await readFile(remote_path, "utf8")).toBe("old content");
    const query = client.callTool({ name: "task", arguments: { action: "output", ...task, wait_seconds: -1 } },
      { signal: controller.signal });
    await Bun.sleep(10);
    controller.abort();
    await expect(query).rejects.toThrow();
    expect(await call("task", { action: "list", target })).toContain(task.task_id);
    gate.release();
    // Completion publishes the file revision independently of a task-output query.
    const deadline = Date.now() + 5000;
    while (!runtime.transfers.list(target).find(item => item.task_id === task.task_id)?.finished) {
      if (Date.now() >= deadline) throw new Error("Upload did not finish");
      await Bun.sleep(5);
    }
    expect(await call("task", { action: "list", target })).toContain(task.task_id);
    await call("edit_file", { target, file_path: remote_path, old_string: "new", new_string: "edited" });
    expect(await readFile(remote_path, "utf8")).toBe("edited content");
    expect(await call("task", { action: "output", ...task, wait_seconds: -1 })).toContain("(completed)");
    expect(await call("task", { action: "list", target })).not.toContain(task.task_id);
  } finally { controller.abort(); gate.restore(); }
}, 20000);

test("stopping a downloaded staging file never replaces its local destination", async () => {
  const local_path = join(fixture.transfers, "cancel-local-target");
  const remote_path = join(fixture.workspace, "cancel-remote-source");
  await writeFile(local_path, "old local file");
  await writeFile(remote_path, "new remote file");
  const gate = holdSftp("get", true);
  try {
    const task = taskScope(await call("transfer", { target, direction: "download", local_path, remote_path, overwrite: true, wait_seconds: 0 }));
    await gate.entered;
    expect(await call("task", { action: "output", ...task, wait_seconds: 0 }))
      .toContain("Progress (approximate): 15 bytes / 15 bytes (100.0%)");
    expect(await call("task", { action: "stop", ...task })).toContain("(cancelled)");
    expect(await readFile(local_path, "utf8")).toBe("old local file");
    expect((await readdir(fixture.transfers)).filter(name => name.startsWith(".neverssh-download-"))).toEqual([]);
  } finally { gate.restore(); }
}, 20000);

test("stopping an upload after SFTP preserves the old destination and removes staging", async () => {
  const local_path = join(fixture.transfers, "stop-source");
  const remote_path = join(fixture.workspace, "stop-target");
  await writeFile(local_path, "replacement");
  await writeFile(remote_path, "original");
  const gate = holdSftp("put", true);
  try {
    const task = taskScope(await call("transfer", { target, direction: "upload", local_path, remote_path, overwrite: true, wait_seconds: 0 }));
    await gate.entered;
    const stopped = await call("task", { action: "stop", ...task });
    expect(stopped).toContain("(cancelled)");
    expect(await call("task", { action: "stop", ...task })).toBe(stopped);
    expect(await readFile(remote_path, "utf8")).toBe("original");
    expect((await readdir(fixture.workspace)).filter(name => name.startsWith(".neverssh-upload-"))).toEqual([]);
    expect(await call("task", { action: "list", target })).toContain(task.task_id);
    expect(await call("task", { action: "output", ...task, wait_seconds: 0 })).toBe(stopped);
    expect(await call("task", { action: "list", target })).not.toContain(task.task_id);
  } finally { gate.restore(); }
}, 20000);

test("transfer admission is bounded and closing a connection cancels its uploads before SSH is retired", async () => {
  const local_path = join(fixture.transfers, "bounded-tasks-source");
  await writeFile(local_path, "payload");
  const gate = holdSftp("put", true);
  try {
    const args = { target, direction: "upload", local_path, wait_seconds: 0 };
    const one = taskScope(await call("transfer", { ...args, remote_path: "bounded-task-one" }));
    const two = taskScope(await call("transfer", { ...args, remote_path: "bounded-task-two" }));
    expect(await call("transfer", { ...args, remote_path: "bounded-task-three" }, true)).toContain("TASK_LIMIT_REACHED");
    await gate.entered;
    await call("host", { action: "close", target });
    const results = await Promise.all([one, two].map(task => call("task", { action: "output", ...task, wait_seconds: -1 })));
    for (const result of results) expect(result).toContain("(cancelled)");
    expect((await readdir(fixture.workspace)).filter(name => name.startsWith(".neverssh-upload-"))).toEqual([]);
    for (const name of ["bounded-task-one", "bounded-task-two", "bounded-task-three"]) {
      expect(await stat(join(fixture.workspace, name)).catch(() => null)).toBeNull();
    }
  } finally { gate.restore(); }
}, 25000);

test("connection close stops Bash and retires admission even while remote staging cleanup is pending", async () => {
  const local_path = join(fixture.transfers, "drain-source");
  const remote_path = join(fixture.workspace, "drain-target");
  await writeFile(local_path, "payload");
  const staged = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const cleanupEntered = Promise.withResolvers<void>();
  const cleanupRelease = Promise.withResolvers<void>();
  const original = runtime.ssh.sftp.bind(runtime.ssh);
  const hook = spyOn(runtime.ssh, "sftp").mockImplementation(async (...args) => {
    if (args[1].some(line => line.startsWith("put "))) {
      await original(...args);
      staged.resolve();
      await bounded(blocked.promise, 15000, "TEST_GATE_TIMEOUT", "Upload gate timed out", args[2]);
    } else if (args[1].some(line => line.startsWith("rm "))) {
      cleanupEntered.resolve();
      await cleanupRelease.promise;
      await original(...args);
    } else await original(...args);
  });
  let closing: Promise<string> | undefined;
  try {
    const bash = taskScope(await call("bash", { target, command: "sleep 20", wait_seconds: 0 }));
    const transfer = taskScope(await call("transfer", { target, direction: "upload", local_path, remote_path, wait_seconds: 0 }));
    await staged.promise;
    closing = call("host", { action: "close", target });
    await cleanupEntered.promise;
    expect(await call("host", { action: "list" })).not.toContain(target);
    expect(await call("bash", { target, command: "true" }, true)).toContain("CONNECTION_LOST");
    expect(await call("task", { action: "output", ...bash, wait_seconds: 3 })).toContain("Reason: connection_closed");
    cleanupRelease.resolve();
    expect(await closing).toContain("remote cleanup confirmed");
    expect(await call("task", { action: "output", ...transfer, wait_seconds: 0 })).toContain("(cancelled)");
    expect((await readdir(fixture.workspace)).filter(name => name.startsWith(".neverssh-upload-"))).toEqual([]);
  } finally {
    blocked.resolve();
    cleanupRelease.resolve();
    await closing?.catch(() => {});
    hook.mockRestore();
  }
}, 25000);

test("cancelling the initial foreground call stops an unreported task instead of leaving it running", async () => {
  const local_path = join(fixture.transfers, "cancel-initial-source");
  const remote_path = join(fixture.workspace, "cancel-initial-target");
  await writeFile(local_path, "payload");
  const gate = holdSftp("put", true);
  const controller = new AbortController();
  try {
    const launch = client.callTool({ name: "transfer", arguments: { target, direction: "upload", local_path, remote_path } },
      { signal: controller.signal, timeout: 20000 });
    await gate.entered;
    const task = runtime.transfers.list(target)[0];
    expect(task).toBeDefined();
    controller.abort();
    await expect(launch).rejects.toThrow();
    const result = await call("task", { action: "output", task_id: task!.task_id, wait_seconds: -1 });
    expect(result).toContain("(cancelled)");
    expect(await stat(remote_path).catch(() => null)).toBeNull();
    expect((await readdir(fixture.workspace)).filter(name => name.startsWith(".neverssh-upload-"))).toEqual([]);
  } finally { controller.abort(); gate.restore(); }
}, 20000);

test.each([false, true])("unconfirmed staging cleanup is retained across closes (stop first: %s)", async (stopFirst) => {
  const local_path = join(fixture.transfers, "unclean-source");
  const remote_path = join(fixture.workspace, "unclean-target");
  await writeFile(local_path, "payload");
  const staged = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const original = runtime.ssh.sftp.bind(runtime.ssh);
  const hook = spyOn(runtime.ssh, "sftp").mockImplementation(async (...args) => {
    if (args[1].some(line => line.startsWith("put "))) {
      await original(...args);
      staged.resolve();
      await bounded(blocked.promise, 15000, "TEST_GATE_TIMEOUT", "Upload gate timed out", args[2]);
    } else if (args[1].some(line => line.startsWith("rm "))) {
      throw new ToolError("SFTP_FAILED", "Fixture cleanup failure");
    } else await original(...args);
  });
  try {
    const task = taskScope(await call("transfer", { target, direction: "upload", local_path, remote_path, wait_seconds: 0 }));
    await staged.promise;
    if (stopFirst) expect(await call("task", { action: "stop", ...task })).toContain("Remote upload staging cleanup could not be confirmed");
    const results = await Promise.all([call("host", { action: "close", target }), call("host", { action: "close", target })]);
    expect(results[0]).toContain("remote cleanup unconfirmed");
    expect(results[1]).toBe(results[0]);
    expect(await call("host", { action: "close", target })).toBe(results[0]);
    const result = await call("task", { action: "output", ...task, wait_seconds: 0 });
    expect(result).toContain("(cancelled)");
    expect(result).toContain("Remote upload staging cleanup could not be confirmed");
    expect(await stat(remote_path).catch(() => null)).toBeNull();
  } finally {
    blocked.resolve();
    hook.mockRestore();
    for (const name of await readdir(fixture.workspace)) {
      if (name.startsWith(".neverssh-upload-")) await unlink(join(fixture.workspace, name));
    }
  }
}, 25000);

test("a lost upload commit response reports an unknown result instead of replaying the mutation", async () => {
  const local_path = join(fixture.transfers, "unknown-source");
  const remote_path = join(fixture.workspace, "unknown-target");
  await writeFile(local_path, "committed payload");
  const original = runtime.ssh.run.bind(runtime.ssh);
  let commits = 0;
  const hook = spyOn(runtime.ssh, "run").mockImplementation(async (...args) => {
    const result = await original(...args);
    if (args[1] === "commit_upload") {
      commits++;
      throw new ToolError("CONNECTION_LOST", "Commit response lost");
    }
    return result;
  });
  try {
    const task = taskScope(await call("transfer", { target, direction: "upload", local_path, remote_path, wait_seconds: 0 }));
    const result = await call("task", { action: "output", ...task, wait_seconds: -1 });
    expect(result).toContain("(unknown)");
    expect(result).toContain("Inspect the destination before retrying");
    expect(await readFile(remote_path, "utf8")).toBe("committed payload");
    expect(commits).toBe(1);
    expect(runtime.files.get(target, remote_path)).toBeUndefined();
  } finally { hook.mockRestore(); }
}, 20000);
