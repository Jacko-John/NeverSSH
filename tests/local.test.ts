/** Exercise the real agent launcher using an isolated home and SSH/SFTP tripwires. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SshFixture } from "./fixture";

const launcher = fileURLToPath(new URL("../bin/neverssh-agent-test", import.meta.url));
let home: string;
let client: Client;

beforeEach(async () => {
  home = await realpath(await mkdtemp("/tmp/neverssh-local-test-"));
  await mkdir(join(home, "bin"));
  await mkdir(join(home, "transfers"));
  for (const name of ["ssh", "sftp"]) {
    await writeFile(join(home, "bin", name), '#!/bin/sh\necho "$0" >> "$HOME/openssh-called"\nexit 91\n', { mode: 0o700 });
  }
  await writeFile(join(home, "ssh_config"), "");
  client = new Client({ name: "local-test", version: "1" });
});

afterEach(async () => {
  try { await client.close(); }
  finally { await rm(home, { recursive: true, force: true }); }
});

async function launch(flags: string[], settings: Record<string, unknown> = {}) {
  const config = join(home, "config.json");
  await writeFile(config, JSON.stringify({ sshConfig: join(home, "ssh_config"), localTransferRoots: [join(home, "transfers")], ...settings }));
  const entry = process.env.NEVERSSH_TEST_ENTRYPOINT;
  await client.connect(new StdioClientTransport({
    command: entry ? process.execPath : launcher, args: [...(entry ? [resolve(entry)] : []), ...flags, "--config", config], cwd: home,
    env: { HOME: home, PATH: `${home}/bin:${process.env.PATH}` },
  }));
}

async function call(name: string, args: Record<string, unknown> = {}, error = false): Promise<string> {
  const response = await client.callTool({ name, arguments: args });
  const message = response.content.map(item => item.type === "text" ? item.text : item.type).join("\n");
  expect(Boolean(response.isError), message).toBe(error);
  return message;
}

function field(text: string, expression: RegExp): string {
  const value = expression.exec(text)?.[1];
  if (!value) throw new Error("Missing response field: " + text);
  return value;
}

for (const enableLocal of [false, true]) {
  for (const noHints of [false, true]) {
    test(`launcher flags are independent: local=${enableLocal}, no-destructive-hints=${noHints}`, async () => {
      await launch([...(enableLocal ? ["--enable-local"] : []), ...(noHints ? ["--no-destructive-hints"] : [])]);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(15);
      const mutating = new Set(["ssh_bash", "ssh_close", "ssh_download", "ssh_edit_file", "ssh_task_stop", "ssh_upload", "ssh_write_file"]);
      for (const tool of tools) {
        expect(tool.annotations, tool.name).toEqual({
          destructiveHint: !noHints && mutating.has(tool.name),
          readOnlyHint: !mutating.has(tool.name) && tool.name !== "ssh_connect", openWorldHint: true,
        });
      }
      expect(await call("ssh_discover")).toBe(enableLocal ? "local" : "No SSH candidates found.");
      expect(await Bun.file(join(home, "openssh-called")).exists()).toBe(false);
    });
  }
}

test("local connect loads the rules and catalog, refreshes skills, and keeps project files in their own workspace", async () => {
  await launch(["--enable-local"]);
  const profile = join(home, ".neverssh");
  const skill = join(profile, "skills", "review");
  await mkdir(join(skill, "references"), { recursive: true });
  await writeFile(join(profile, "AGENTS.md"), "Run the local checks.\n");
  await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review the project.\n---\nRead the local checklist.\n");
  await writeFile(join(skill, "references", "check.md"), "Check the diff.\n");

  const connected = await call("ssh_connect", { host: "local" });
  const connection_id = field(connected, /^Connection: ([a-f0-9]{8})$/m);
  const workspace_id = field(connected, /^Workspace: (ws_[a-f0-9]{8})$/m);
  expect(connected).toContain("Local root: " + profile);
  expect(connected).toContain("Local connection instructions: " + join(profile, "AGENTS.md"));
  expect(connected).toContain("Run the local checks.");
  expect(connected).toContain("- review: Review the project.");
  expect(connected).not.toContain("Read the local checklist.");
  const selected = { workspace_id, skill_name: "review" };
  expect(await call("ssh_skill_read", selected)).toContain("Read the local checklist.");
  expect(await call("ssh_skill_read", { ...selected, resource: "references/check.md" })).toContain("Check the diff.");
  expect(await call("ssh_skill_read", { ...selected, resource: "../../AGENTS.md" }, true)).toContain("Error:");
  await call("ssh_read_file", { workspace_id, file_path: "AGENTS.md",
    workspace_rules_ack: field(connected, /^workspace_rules_ack: ([a-f0-9]{64})$/m) });

  await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Updated catalog.\n---\nUpdated checklist.\n");
  const refreshes = await Promise.all(Array.from({ length: 6 }, () => call("ssh_connect", { host: "local" })));
  for (const refreshed of refreshes) {
    expect(refreshed).toContain("Workspace: " + workspace_id);
    expect(refreshed).toContain("Connection: " + connection_id);
    expect(refreshed).toContain("Run the local checks.");
    expect(refreshed).toContain("- review: Updated catalog.");
  }
  expect(await call("ssh_skill_read", selected)).toContain("Updated checklist.");

  const project = join(home, "project");
  await mkdir(project);
  await writeFile(join(project, "AGENTS.md"), "Use the project tests.\n");
  await writeFile(join(project, "sample.txt"), "before");
  const opened = await call("ssh_workspace_open", { connection_id, path: project });
  expect(opened).toContain("Local root: " + project);
  const scope = { workspace_id: field(opened, /^Workspace: (ws_[a-f0-9]{8})$/m) };
  const file = { ...scope, file_path: "sample.txt" };
  const edit = { ...file, old_string: "before", new_string: "after" };
  const ack = field(opened, /^workspace_rules_ack: ([a-f0-9]{64})$/m);
  expect(await call("ssh_edit_file", edit, true)).toContain("WORKSPACE_RULES_CHANGED");
  expect(await call("ssh_edit_file", { ...edit, workspace_rules_ack: ack }, true)).toContain("FILE_NOT_READ");
  expect(await call("ssh_read_file", file)).toContain("before");
  await call("ssh_edit_file", edit);
  expect(await readFile(join(project, "sample.txt"), "utf8")).toBe("after");
  await call("ssh_write_file", { ...scope, file_path: "new.txt", content: "saved" });
  expect(await call("ssh_bash", { ...scope, command: "pwd; cat new.txt" })).toBe(project + "\nsaved");
  const background = await call("ssh_bash", { connection_id, command: "sleep 20", run_in_background: true });
  const task = { task_id: field(background, /^Task: (task_[a-f0-9]{8})/m) };
  expect(await call("ssh_task_list", { connection_id })).toContain(task.task_id);
  expect(await call("ssh_task_stop", task)).toContain("(stopped)");
  expect(await call("ssh_task_output", { ...task, wait_seconds: -1 })).toContain("(stopped)");
  expect(await call("ssh_sessions")).toContain("@local (local process)");
  expect(await call("ssh_close", { connection_id })).toContain("local cleanup confirmed");
  expect(await call("ssh_sessions")).toBe("No active connections.");
  expect(await call("ssh_skill_read", selected, true)).toContain("CONNECTION_LOST");
  expect(await Bun.file(join(home, "openssh-called")).exists()).toBe(false);
}, 20000);

test("an empty home supports local binary upload and download with normal staging and limits", async () => {
  const maxTransferBytes = 512 * 1024;
  await launch(["--enable-local"], { access: { allow: [{ host: "local" }] }, maxTransferBytes });
  expect(await call("ssh_discover")).toBe("local");
  for (const options of [{ user: "somebody" }, { port: 2222 }]) {
    expect(await call("ssh_connect", { host: "local", ...options }, true)).toContain("INVALID_LOCAL_TARGET");
  }
  const connected = await call("ssh_connect", { host: "local" });
  expect(connected).toContain("No AGENTS.md");
  const connection_id = field(connected, /^Connection: ([a-f0-9]{8})$/m);
  const source = join(home, "transfers", "in [1].bin");
  const destination = join(home, "transfers", "out #2.bin");
  const bytes = Buffer.alloc(maxTransferBytes, Buffer.from([0, 255, 1, 128]));
  await writeFile(source, bytes);
  const paths = { connection_id, remotePath: "~/work/out [1].bin" };
  const upload = { ...paths, localPath: source };
  const pending = await call("ssh_upload", { ...upload, wait_seconds: 0 });
  const task_id = field(pending, /^Task: (task_[a-f0-9]{8})/m);
  expect(await call("ssh_task_output", { task_id, wait_seconds: -1 })).toContain("Uploaded");
  expect(await readFile(join(home, "work", "out [1].bin"))).toEqual(bytes);
  expect(await call("ssh_upload", upload, true)).toContain("File exists");
  expect(await call("ssh_download", { ...paths, localPath: destination })).toContain("Downloaded");
  expect(await readFile(destination)).toEqual(bytes);
  expect(await call("ssh_download", { ...paths, localPath: destination }, true)).toContain("exists");
  expect(await call("ssh_download", { ...paths, localPath: join(home, "outside") }, true)).toContain("outside localTransferRoots");
  await writeFile(source, Buffer.alloc(maxTransferBytes + 1));
  expect(await call("ssh_upload", { ...upload, overwrite: true }, true)).toContain("maxTransferBytes");
  expect(await readFile(join(home, "work", "out [1].bin"))).toEqual(bytes);
  await call("ssh_close", { connection_id });
  expect(await Bun.file(join(home, "openssh-called")).exists()).toBe(false);
}, 15000);

test("local access rules apply before startup and an SSH alias named local stays usable without the flag", async () => {
  await writeFile(join(home, "ssh_config"), "Host local\n  HostName fixture.invalid\n");
  await launch(["--enable-local"], { access: { deny: [{ host: "local" }] } });
  expect(await call("ssh_discover")).toBe("No SSH candidates found.");
  expect(await call("ssh_connect", { host: "local" }, true)).toContain("TARGET_DENIED");
  expect(await Bun.file(join(home, "openssh-called")).exists()).toBe(false);
  await client.close();
  client = new Client({ name: "ssh-only-test", version: "1" });
  await launch([]);
  expect(await call("ssh_discover")).toBe("local");
  expect(await call("ssh_connect", { host: "local" }, true)).toContain("SSH_FAILED");
  expect(await readFile(join(home, "openssh-called"), "utf8")).toContain("/bin/ssh");
});

test("invalid first-connect guidance retires the unpublished worker and a failed refresh preserves a live connection", async () => {
  await launch(["--enable-local"]);
  const rule = join(home, ".neverssh", "AGENTS.md");
  await mkdir(rule, { recursive: true });
  expect(await call("ssh_connect", { host: "local" }, true)).toContain("AGENTS.md");
  expect(await call("ssh_sessions")).toBe("No active connections.");
  await rmdir(rule);
  await writeFile(rule, "Fixed guidance.\n");
  const connected = await call("ssh_connect", { host: "local" });
  const connection_id = field(connected, /^Connection: ([a-f0-9]{8})$/m);
  expect(connected).toContain("Fixed guidance.");
  await unlink(rule);
  await mkdir(rule);
  expect(await call("ssh_connect", { host: "local" }, true)).toContain("AGENTS.md");
  expect(await call("ssh_bash", { connection_id, command: "printf ready" })).toBe("ready");
  expect(await call("ssh_sessions")).toContain(connection_id);
}, 15000);

test("one stdio client can use both the local worker and an authenticated SSH connection", async () => {
  const remote = new SshFixture();
  try {
    await remote.start();
    for (const name of ["ssh", "sftp"]) await unlink(join(home, "bin", name));
    await launch(["--enable-local", "--no-destructive-hints"], { sshConfig: remote.config.sshConfig });
    const connected = await call("ssh_connect", { host: "local" });
    const localId = field(connected, /^Connection: ([a-f0-9]{8})$/m);
    const remoteResult = await call("ssh_connect", { host: "fixture" });
    const remoteId = field(remoteResult, /^Connection: ([a-f0-9]{8})$/);
    expect(remoteId).not.toBe(localId);
    expect(await call("ssh_bash", { connection_id: remoteId, command: "pwd" })).toBe(remote.workspace + "\n");
    expect(await call("ssh_bash", { connection_id: localId, command: "pwd" })).toBe(home + "\n");
    await call("ssh_close", { connection_id: localId });
    expect(await call("ssh_bash", { connection_id: remoteId, command: "printf connected" })).toBe("connected");
    await call("ssh_close", { connection_id: remoteId });
  } finally { await remote.close(); }
}, 20000);
