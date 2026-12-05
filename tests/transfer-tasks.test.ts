/** Control transfer timing without replacing the real OpenSSH/SFTP data path. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bounded, ToolError } from "../src/errors";
import { createServer } from "../src/mcp/server";
import { Runtime } from "../src/runtime";
import { SshFixture } from "./fixture";

const fixture = new SshFixture();
let runtime: Runtime;
let client: Client;
let connection_id: string;

beforeAll(async () => { await fixture.start(); }, 20000);
afterAll(async () => { await fixture.close(); }, 15000);
beforeEach(async () => {
  runtime = new Runtime(fixture.config);
  client = new Client({ name: "transfer-tasks-test", version: "1" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await createServer(runtime).connect(remote);
  await client.connect(local);
  const connected = await call("ssh_connect", { host: "fixture" });
  connection_id = connected.slice("Connection: ".length);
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

test("a timed download hands off its task, leaves other tools usable, and retains a repeatable result", async () => {
  const remotePath = join(fixture.workspace, "async-download");
  const localPath = join(fixture.transfers, "async-received");
  const data = Buffer.alloc(512 * 1024, 7);
  await writeFile(remotePath, data);
  const gate = holdSftp("get");
  try {
    const task = taskScope(await call("ssh_download", { connection_id, remotePath, localPath, wait_seconds: 0.01 }));
    await gate.entered;
    expect(await call("ssh_task_list", { connection_id })).toContain(task.task_id);
    expect(await call("ssh_task_output", { ...task, wait_seconds: 0 })).toContain("(transferring)");
    expect(await call("ssh_bash", { connection_id, command: "printf ready" })).toBe("ready");
    expect(await stat(localPath).catch(() => null)).toBeNull();
    gate.release();
    const result = await call("ssh_task_output", { ...task, wait_seconds: -1 });
    expect(result).toContain("(completed)");
    expect(result).toContain("Downloaded");
    expect(await readFile(localPath)).toEqual(data);
    expect(await call("ssh_task_output", { ...task, wait_seconds: 0 })).toBe(result);
    expect(await call("ssh_task_list", { connection_id })).not.toContain(task.task_id);
  } finally { gate.restore(); }
}, 20000);

test("an upload reports staged progress, is not committed at 100%, and survives query cancellation", async () => {
  const localPath = join(fixture.transfers, "async-upload");
  const remotePath = join(fixture.workspace, "async-upload");
  await writeFile(localPath, "new content");
  await writeFile(remotePath, "old content");
  const gate = holdSftp("put", true);
  const controller = new AbortController();
  try {
    const task = taskScope(await call("ssh_upload", { connection_id, localPath, remotePath, overwrite: true, wait_seconds: 0 }));
    await gate.entered;
    const progress = await call("ssh_task_output", { ...task, wait_seconds: 0 });
    expect(progress).toContain("(transferring)");
    expect(progress).toContain("Progress (approximate): 11 bytes / 11 bytes (100.0%)");
    expect(await readFile(remotePath, "utf8")).toBe("old content");
    const query = client.callTool({ name: "ssh_task_output", arguments: { ...task, wait_seconds: -1 } },
      { signal: controller.signal });
    await Bun.sleep(10);
    controller.abort();
    await expect(query).rejects.toThrow();
    expect(await call("ssh_task_list", { connection_id })).toContain(task.task_id);
    gate.release();
    // Completion publishes the file revision independently of a task-output query.
    const deadline = Date.now() + 5000;
    while (!runtime.transfers.list(connection_id).find(item => item.task_id === task.task_id)?.finished) {
      if (Date.now() >= deadline) throw new Error("Upload did not finish");
      await Bun.sleep(5);
    }
    expect(await call("ssh_task_list", { connection_id })).toContain(task.task_id);
    await call("ssh_edit_file", { connection_id, file_path: remotePath, old_string: "new", new_string: "edited" });
    expect(await readFile(remotePath, "utf8")).toBe("edited content");
    expect(await call("ssh_task_output", { ...task, wait_seconds: -1 })).toContain("(completed)");
    expect(await call("ssh_task_list", { connection_id })).not.toContain(task.task_id);
  } finally { controller.abort(); gate.restore(); }
}, 20000);

test("stopping a downloaded staging file never replaces its local destination", async () => {
  const localPath = join(fixture.transfers, "cancel-local-target");
  const remotePath = join(fixture.workspace, "cancel-remote-source");
  await writeFile(localPath, "old local file");
  await writeFile(remotePath, "new remote file");
  const gate = holdSftp("get", true);
  try {
    const task = taskScope(await call("ssh_download", { connection_id, localPath, remotePath, overwrite: true, wait_seconds: 0 }));
    await gate.entered;
    expect(await call("ssh_task_output", { ...task, wait_seconds: 0 }))
      .toContain("Progress (approximate): 15 bytes / 15 bytes (100.0%)");
    expect(await call("ssh_task_stop", task)).toContain("(cancelled)");
    expect(await readFile(localPath, "utf8")).toBe("old local file");
    expect((await readdir(fixture.transfers)).filter(name => name.startsWith(".neverssh-download-"))).toEqual([]);
  } finally { gate.restore(); }
}, 20000);

test("stopping an upload after SFTP preserves the old destination and removes staging", async () => {
  const localPath = join(fixture.transfers, "stop-source");
  const remotePath = join(fixture.workspace, "stop-target");
  await writeFile(localPath, "replacement");
  await writeFile(remotePath, "original");
  const gate = holdSftp("put", true);
  try {
    const task = taskScope(await call("ssh_upload", { connection_id, localPath, remotePath, overwrite: true, wait_seconds: 0 }));
    await gate.entered;
    const stopped = await call("ssh_task_stop", task);
    expect(stopped).toContain("(cancelled)");
    expect(await call("ssh_task_stop", task)).toBe(stopped);
    expect(await readFile(remotePath, "utf8")).toBe("original");
    expect((await readdir(fixture.workspace)).filter(name => name.startsWith(".neverssh-upload-"))).toEqual([]);
    expect(await call("ssh_task_list", { connection_id })).toContain(task.task_id);
    expect(await call("ssh_task_output", { ...task, wait_seconds: 0 })).toBe(stopped);
    expect(await call("ssh_task_list", { connection_id })).not.toContain(task.task_id);
  } finally { gate.restore(); }
}, 20000);

test("transfer admission is bounded and closing a connection cancels its uploads before SSH is retired", async () => {
  const localPath = join(fixture.transfers, "bounded-tasks-source");
  await writeFile(localPath, "payload");
  const gate = holdSftp("put", true);
  try {
    const args = { connection_id, localPath, wait_seconds: 0 };
    const one = taskScope(await call("ssh_upload", { ...args, remotePath: "bounded-task-one" }));
    const two = taskScope(await call("ssh_upload", { ...args, remotePath: "bounded-task-two" }));
    expect(await call("ssh_upload", { ...args, remotePath: "bounded-task-three" }, true)).toContain("TASK_LIMIT_REACHED");
    await gate.entered;
    await call("ssh_close", { connection_id });
    const results = await Promise.all([one, two].map(task => call("ssh_task_output", { ...task, wait_seconds: -1 })));
    for (const result of results) expect(result).toContain("(cancelled)");
    expect((await readdir(fixture.workspace)).filter(name => name.startsWith(".neverssh-upload-"))).toEqual([]);
    for (const name of ["bounded-task-one", "bounded-task-two", "bounded-task-three"]) {
      expect(await stat(join(fixture.workspace, name)).catch(() => null)).toBeNull();
    }
  } finally { gate.restore(); }
}, 25000);

test("connection close stops Bash and retires admission even while remote staging cleanup is pending", async () => {
  const localPath = join(fixture.transfers, "drain-source");
  const remotePath = join(fixture.workspace, "drain-target");
  await writeFile(localPath, "payload");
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
    const bash = taskScope(await call("ssh_bash", { connection_id, command: "sleep 20", wait_seconds: 0 }));
    const transfer = taskScope(await call("ssh_upload", { connection_id, localPath, remotePath, wait_seconds: 0 }));
    await staged.promise;
    closing = call("ssh_close", { connection_id });
    await cleanupEntered.promise;
    expect(await call("ssh_sessions")).not.toContain(connection_id);
    expect(await call("ssh_bash", { connection_id, command: "true" }, true)).toContain("CONNECTION_LOST");
    expect(await call("ssh_task_output", { ...bash, wait_seconds: 3 })).toContain("Reason: connection_closed");
    cleanupRelease.resolve();
    expect(await closing).toContain("remote cleanup confirmed");
    expect(await call("ssh_task_output", { ...transfer, wait_seconds: 0 })).toContain("(cancelled)");
    expect((await readdir(fixture.workspace)).filter(name => name.startsWith(".neverssh-upload-"))).toEqual([]);
  } finally {
    blocked.resolve();
    cleanupRelease.resolve();
    await closing?.catch(() => {});
    hook.mockRestore();
  }
}, 25000);

test("cancelling the initial foreground call stops an unreported task instead of leaving it running", async () => {
  const localPath = join(fixture.transfers, "cancel-initial-source");
  const remotePath = join(fixture.workspace, "cancel-initial-target");
  await writeFile(localPath, "payload");
  const gate = holdSftp("put", true);
  const controller = new AbortController();
  try {
    const launch = client.callTool({ name: "ssh_upload", arguments: { connection_id, localPath, remotePath } },
      { signal: controller.signal, timeout: 20000 });
    await gate.entered;
    const task = runtime.transfers.list(connection_id)[0];
    expect(task).toBeDefined();
    controller.abort();
    await expect(launch).rejects.toThrow();
    const result = await call("ssh_task_output", { task_id: task!.task_id, wait_seconds: -1 });
    expect(result).toContain("(cancelled)");
    expect(await stat(remotePath).catch(() => null)).toBeNull();
    expect((await readdir(fixture.workspace)).filter(name => name.startsWith(".neverssh-upload-"))).toEqual([]);
  } finally { controller.abort(); gate.restore(); }
}, 20000);

test.each([false, true])("unconfirmed staging cleanup is retained across closes (stop first: %s)", async (stopFirst) => {
  const localPath = join(fixture.transfers, "unclean-source");
  const remotePath = join(fixture.workspace, "unclean-target");
  await writeFile(localPath, "payload");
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
    const task = taskScope(await call("ssh_upload", { connection_id, localPath, remotePath, wait_seconds: 0 }));
    await staged.promise;
    if (stopFirst) expect(await call("ssh_task_stop", task)).toContain("Remote upload staging cleanup could not be confirmed");
    const results = await Promise.all([call("ssh_close", { connection_id }), call("ssh_close", { connection_id })]);
    expect(results[0]).toContain("remote cleanup unconfirmed");
    expect(results[1]).toBe(results[0]);
    expect(await call("ssh_close", { connection_id })).toBe(results[0]);
    const result = await call("ssh_task_output", { ...task, wait_seconds: 0 });
    expect(result).toContain("(cancelled)");
    expect(result).toContain("Remote upload staging cleanup could not be confirmed");
    expect(await stat(remotePath).catch(() => null)).toBeNull();
  } finally {
    blocked.resolve();
    hook.mockRestore();
    for (const name of await readdir(fixture.workspace)) {
      if (name.startsWith(".neverssh-upload-")) await unlink(join(fixture.workspace, name));
    }
  }
}, 25000);

test("a lost upload commit response reports an unknown result instead of replaying the mutation", async () => {
  const localPath = join(fixture.transfers, "unknown-source");
  const remotePath = join(fixture.workspace, "unknown-target");
  await writeFile(localPath, "committed payload");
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
    const task = taskScope(await call("ssh_upload", { connection_id, localPath, remotePath, wait_seconds: 0 }));
    const result = await call("ssh_task_output", { ...task, wait_seconds: -1 });
    expect(result).toContain("(unknown)");
    expect(result).toContain("Inspect the destination before retrying");
    expect(await readFile(remotePath, "utf8")).toBe("committed payload");
    expect(commits).toBe(1);
    expect(runtime.files.get(connection_id, remotePath)).toBeUndefined();
  } finally { hook.mockRestore(); }
}, 20000);
