/** Exercise local host mode, decoupled personal profiles, and capability flags end to end. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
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
      await launch([...(enableLocal ? ["--local"] : []), ...(noHints ? ["--no-destructive-hints"] : [])]);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(9);
      const readOnly = new Set(["read_file", "workspace_open", "skill_read"]);
      for (const tool of tools) {
        expect(tool.annotations, tool.name).toEqual({
          destructiveHint: !noHints && !readOnly.has(tool.name),
          readOnlyHint: readOnly.has(tool.name),
          openWorldHint: true,
        });
      }
      expect(await call("host")).toBe(enableLocal ? "local" : "No hosts available.");
      expect(await Bun.file(join(home, "openssh-called")).exists()).toBe(false);
    });
  }
}

test("standalone mode delivers personal profile once, updates on change, and supports lazy local workspaces", async () => {
  await launch(["--standalone"]);
  const profile = join(home, ".neverssh");
  const skill = join(profile, "skills", "review");
  await mkdir(join(skill, "references"), { recursive: true });
  await writeFile(join(profile, "AGENTS.md"), "Run the local checks.\n");
  await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review the project.\n---\nRead the local checklist.\n");
  await writeFile(join(skill, "references", "check.md"), "Check the diff.\n");

  // First host list delivers personal rules and skills once.
  const firstList = await call("host");
  expect(firstList).toContain("local");
  expect(firstList).toContain("Personal instructions:");
  expect(firstList).toContain("Run the local checks.");
  expect(firstList).toContain("Personal skills:");
  expect(firstList).toContain("- review: Review the project.");
  expect(firstList).not.toContain("Read the local checklist.");

  // Subsequent unchanged calls do not repeat the personal profile.
  const secondList = await call("host");
  expect(secondList).toBe("local");

  // Personal skills work without passing any connection or workspace target.
  const personal = await call("skill_read", { skill_name: "review" });
  expect(personal).toContain("Read the local checklist.");
  expect(personal).toContain("Scope: personal");
  expect(personal).not.toMatch(/Workspace:|workspace_rules_ack|[0-9a-f]{64}/);
  expect(await call("skill_read", { skill_name: "review", resource: "references/check.md" })).toContain("Check the diff.");
  expect(await call("skill_read", { skill_name: "review", resource: "../../AGENTS.md" }, true)).toContain("Error:");

  // Updating a skill updates the catalog on the next list without re-dumping unchanged rules.
  await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Updated catalog.\n---\nUpdated checklist.\n");
  const refreshed = await call("host");
  expect(refreshed).toContain("- review: Updated catalog.");
  expect(refreshed).not.toContain("Run the local checks.");
  expect(await call("skill_read", { skill_name: "review" })).toContain("Updated checklist.");

  // reread_profile recovers full personal rules and catalog after context loss.
  const recovered = await call("host", { action: "list", reread_profile: true });
  expect(recovered).toContain("Run the local checks.");
  expect(recovered).toContain("- review: Updated catalog.");

  // workspace_open lazily connects to "local" in one step.
  const project = join(home, "project");
  await mkdir(project);
  await writeFile(join(project, "AGENTS.md"), "Use the project tests.\n");
  await writeFile(join(project, "sample.txt"), "before");
  const opened = await call("workspace_open", { target: "local", path: project });
  expect(opened).toContain("Local root: " + project);
  expect(opened).toContain("Use the project tests.");
  const ws = field(opened, /^Workspace: (ws_[a-f0-9]{8})$/m);
  const file = { target: ws, file_path: "sample.txt" };
  const edit = { ...file, old_string: "before", new_string: "after" };
  expect(await call("edit_file", edit, true)).toContain("FILE_NOT_READ");
  expect(await call("read_file", file)).toContain("before");
  await call("edit_file", edit);
  expect(await readFile(join(project, "sample.txt"), "utf8")).toBe("after");
  await call("write_file", { target: ws, file_path: "new.txt", content: "saved" });
  expect(await call("bash", { target: ws, command: "pwd; cat new.txt" })).toBe(project + "\nsaved");

  const background = await call("bash", { target: "local", command: "sleep 20", run_in_background: true });
  const task_id = field(background, /^Task: (task_[a-f0-9]{8})/m);
  expect(await call("task", { action: "list", target: "local" })).toContain(task_id);
  expect(await call("task", { action: "stop", task_id })).toContain("(stopped)");
  expect(await call("task", { action: "output", task_id, wait_seconds: -1 })).toContain("(stopped)");
  expect(await call("host")).toContain("local  connected");
  expect(await call("host", { action: "close", target: "local" })).toContain("local cleanup confirmed");
  expect(await call("host")).toBe("local");

  // Personal skill reading remains available even after closing the local worker connection.
  expect(await call("skill_read", { skill_name: "review" })).toContain("Updated checklist.");
  expect(await Bun.file(join(home, "openssh-called")).exists()).toBe(false);
}, 20000);

test("profile file-access gate pauses with PROFILE_RULES_CHANGED before touching a file when personal rules are unseen", async () => {
  await launch(["--standalone"]);
  const profile = join(home, ".neverssh");
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, "AGENTS.md"), "Never touch secrets.\n");
  const sample = join(home, "hello.txt");
  await writeFile(sample, "hello");

  const paused = await call("read_file", { target: "local", file_path: sample }, true);
  expect(paused).toContain("PROFILE_RULES_CHANGED");
  expect(paused).toContain("Never touch secrets.");
  expect(paused).not.toContain("     1\thello");

  // Retrying after delivery reads the file directly.
  expect(await call("read_file", { target: "local", file_path: sample })).toContain("hello");

  // Editing personal rules re-triggers the gate once before the next file operation.
  await writeFile(join(profile, "AGENTS.md"), "Updated personal rule.\n");
  const updatedPause = await call("read_file", { target: "local", file_path: sample }, true);
  expect(updatedPause).toContain("PROFILE_RULES_CHANGED");
  expect(updatedPause).toContain("Updated personal rule.");
  expect(await call("read_file", { target: "local", file_path: sample })).toContain("hello");
}, 15000);

test("an empty home supports local single-stage binary upload and download with staging and limits", async () => {
  const maxTransferBytes = 512 * 1024;
  await launch(["--local"], { allow: ["local"], maxTransferBytes });
  expect(await call("host")).toBe("local");
  for (const options of [{ user: "somebody" }, { port: 2222 }]) {
    expect(await call("host", { action: "connect", target: "local", ...options }, true)).toContain("INVALID_LOCAL_TARGET");
  }
  const source = join(home, "transfers", "in [1].bin");
  const destination = join(home, "transfers", "out #2.bin");
  const bytes = Buffer.alloc(maxTransferBytes, Buffer.from([0, 255, 1, 128]));
  await writeFile(source, bytes);
  const base = { target: "local", remote_path: "~/work/out [1].bin" };
  const pending = await call("transfer", { ...base, direction: "upload", local_path: source, wait_seconds: 0 });
  const task_id = field(pending, /^Task: (task_[a-f0-9]{8})/m);
  expect(await call("task", { action: "output", task_id, wait_seconds: -1 })).toContain("Uploaded");
  expect(await readFile(join(home, "work", "out [1].bin"))).toEqual(bytes);
  expect(await call("transfer", { ...base, direction: "upload", local_path: source }, true)).toContain("File exists");
  expect(await call("transfer", { ...base, direction: "download", local_path: destination })).toContain("Downloaded");
  expect(await readFile(destination)).toEqual(bytes);
  expect(await call("transfer", { ...base, direction: "download", local_path: destination }, true)).toContain("exists");
  expect(await call("transfer", { ...base, direction: "download", local_path: join(home, "outside") }, true)).toContain("outside localTransferRoots");
  await writeFile(source, Buffer.alloc(maxTransferBytes + 1));
  expect(await call("transfer", { ...base, direction: "upload", local_path: source, overwrite: true }, true)).toContain("maxTransferBytes");
  expect(await readFile(join(home, "work", "out [1].bin"))).toEqual(bytes);
  expect(await call("transfer", { ...base, direction: "upload", local_path: source, remote_path: "~/new-parent/out" }, true)).toContain("maxTransferBytes");
  expect(await stat(join(home, "new-parent")).catch(() => null)).toBeNull();
  await call("host", { action: "close", target: "local" });
  expect(await Bun.file(join(home, "openssh-called")).exists()).toBe(false);
}, 15000);

test("local access rules apply before startup and an SSH alias named local stays usable without the flag", async () => {
  await writeFile(join(home, "ssh_config"), "Host local\n  HostName fixture.invalid\n");
  await launch(["--local"], { deny: ["local"] });
  expect(await call("host")).toBe("No hosts available.");
  expect(await call("host", { action: "connect", target: "local" }, true)).toContain("TARGET_DENIED");
  expect(await Bun.file(join(home, "openssh-called")).exists()).toBe(false);
  await client.close();
  client = new Client({ name: "ssh-only-test", version: "1" });
  await launch([]);
  expect(await call("host")).toBe("local");
  expect(await call("host", { action: "connect", target: "local" }, true)).toContain("SSH_FAILED");
  expect(await readFile(join(home, "openssh-called"), "utf8")).toContain("/bin/ssh");
});

test("unreadable personal profile fails closed without breaking an existing local connection", async () => {
  await launch(["--standalone"]);
  const rule = join(home, ".neverssh", "AGENTS.md");
  await mkdir(rule, { recursive: true });
  expect(await call("host", { action: "list" }, true)).toContain("AGENTS.md");
  await rmdir(rule);
  await writeFile(rule, "Fixed guidance.\n");
  const connected = await call("host", { action: "connect", target: "local" });
  expect(connected).toContain("Connected: local");
  expect(connected).toContain("Fixed guidance.");
  await unlink(rule);
  await mkdir(rule);
  expect(await call("host", { action: "list" }, true)).toContain("AGENTS.md");
  await rmdir(rule);
  const removed = await call("bash", { target: "local", command: "printf ready" });
  expect(removed).toContain("ready");
  expect(removed).toContain("Personal instructions removed:");
  expect(await call("bash", { target: "local", command: "printf ready" })).toBe("ready");
}, 15000);

test("a profile error precedes Bash effects and leaves project rules pending for the first successful open", async () => {
  await launch(["--standalone"]);
  const profileRule = join(home, ".neverssh", "AGENTS.md");
  const project = join(home, "project");
  await mkdir(profileRule, { recursive: true });
  await mkdir(project);
  await writeFile(join(project, "AGENTS.md"), "Keep the project checklist.\n");
  const opened = { target: "local", path: project };
  expect(await call("workspace_open", opened, true)).toContain("PROFILE_UNAVAILABLE");
  expect(await call("bash", { target: "local", command: "printf run >> attempts" }, true)).toContain("PROFILE_UNAVAILABLE");
  expect(await call("bash", { target: "local", command: "printf run >> attempts", run_in_background: true }, true)).toContain("PROFILE_UNAVAILABLE");
  expect(await call("task", { action: "list" })).toBe("No tasks.");
  expect(await stat(join(home, "attempts")).catch(() => null)).toBeNull();
  await rmdir(profileRule);
  expect(await call("workspace_open", opened)).toContain("Keep the project checklist.");
  expect(await call("workspace_open", opened)).toContain("already shown");
  await call("bash", { target: "local", command: "printf run >> attempts" });
  expect(await readFile(join(home, "attempts"), "utf8")).toBe("run");
  expect(await call("bash", { target: "local", command: "mkdir .neverssh/AGENTS.md && printf finished" })).toBe("finished");
  expect(await call("host", {}, true)).toContain("PROFILE_UNAVAILABLE");
});

test("personal guidance preserves literal whitespace and announces removal of the last skill once", async () => {
  await launch(["--standalone"]);
  const directory = join(home, ".neverssh");
  const skill = join(directory, "skills", "example");
  await mkdir(skill, { recursive: true });
  const literal = "Preserve this example.\n\nstart\n\n\nend\n";
  await writeFile(join(directory, "rules.md"), literal);
  await symlink("rules.md", join(directory, "AGENTS.md"));
  await writeFile(join(skill, "SKILL.md"), "---\nname: example\ndescription: One example.\n---\nBody.\n");
  const first = await call("host");
  expect(first).toContain(literal);
  expect(first).toContain("- example: One example.");
  await rm(skill, { recursive: true });
  expect(await call("host")).toContain("Personal skills: none.");
  expect(await call("host")).toBe("local");
  expect(await call("skill_read", { skill_name: "example" }, true)).toContain("SKILL_NOT_FOUND");
});

test("configured personal rules must resolve inside their own directory", async () => {
  const directory = join(home, "my-profile");
  await mkdir(directory);
  const rule = join(directory, "instructions");
  await symlink("..", rule);
  await launch([], { profile: { rules: [rule], skills: [] } });
  expect(await call("host", {}, true)).toContain("outside their configured directory");
  await unlink(rule);
  await writeFile(join(directory, "team.md"), "Use the team checklist.\n");
  await symlink("team.md", rule);
  expect(await call("host")).toContain("Use the team checklist.");
});

test("personal profile works on a remote SSH host without enabling or connecting to local", async () => {
  const remote = new SshFixture();
  try {
    await remote.start();
    for (const name of ["ssh", "sftp"]) await unlink(join(home, "bin", name));
    const profile = join(home, ".neverssh");
    await mkdir(join(profile, "skills", "triage"), { recursive: true });
    await writeFile(join(profile, "AGENTS.md"), "Always inspect logs first.\n");
    await writeFile(join(profile, "skills", "triage", "SKILL.md"), "---\nname: triage\ndescription: Triage incidents.\n---\nCheck stderr first.\n");

    await launch(["--profile", "--no-destructive-hints"], { sshConfig: remote.config.sshConfig });
    const opened = await call("workspace_open", { target: "fixture", path: remote.workspace });
    expect(opened).toContain("Always inspect logs first.");
    expect(opened).toContain("- triage: Triage incidents.");
    const skill = await call("skill_read", { skill_name: "triage" });
    expect(skill).toContain("Check stderr first.");
    expect(skill).toContain("Host source:");
    expect(await call("bash", { target: "fixture", command: "pwd" })).toBe(remote.workspace + "\n");
    await call("host", { action: "close", target: "fixture" });
  } finally { await remote.close(); }
}, 20000);

test("one stdio client routes the local worker and the SSH alias LOCAL independently", async () => {
  const remote = new SshFixture();
  try {
    await remote.start();
    for (const name of ["ssh", "sftp"]) await unlink(join(home, "bin", name));
    const config = (await readFile(remote.config.sshConfig!, "utf8")).replace("Host fixture ", "Host LOCAL fixture ");
    await writeFile(join(home, "ssh_config"), config);
    await launch(["--local", "--no-destructive-hints"]);
    expect(await call("bash", { target: "LOCAL", command: "pwd" })).toBe(remote.workspace + "\n");
    expect(await call("bash", { target: "local", command: "pwd" })).toBe(home + "\n");
    const hosts = await call("host");
    expect(field(hosts, /^local  connected  (conn_\w+)/m)).not.toBe(field(hosts, /^LOCAL  connected  (conn_\w+)/m));
    await call("host", { action: "close", target: "local" });
    expect(await call("bash", { target: "LOCAL", command: "pwd" })).toBe(remote.workspace + "\n");
    await call("host", { action: "close", target: "LOCAL" });
  } finally { await remote.close(); }
}, 20000);

test("connect timeout during local Python probe stops immediately without falling back to uv", async () => {
  await writeFile(join(home, "bin", "python3"), '#!/bin/sh\nexec sleep 10\n', { mode: 0o700 });
  await writeFile(join(home, "bin", "uv"), '#!/bin/sh\necho called > "$HOME/uv-called"\nexit 1\n', { mode: 0o700 });
  await launch(["--local"]);
  expect(await call("host", { action: "connect", target: "local", timeout_seconds: 1 }, true)).toContain("CONNECT_TIMEOUT");
  expect(await Bun.file(join(home, "uv-called")).exists()).toBe(false);
}, 10000);

test("default config loads automatically from ~/.neverssh/config.json without --config", async () => {
  await mkdir(join(home, ".neverssh"), { recursive: true });
  await writeFile(join(home, ".neverssh", "config.json"), JSON.stringify({
    sshConfig: join(home, "ssh_config"),
    local: true,
    profile: true,
    destructiveHints: false,
  }));
  await writeFile(join(home, ".neverssh", "AGENTS.md"), "Auto-loaded home config rule.\n");
  const entry = process.env.NEVERSSH_TEST_ENTRYPOINT;
  await client.connect(new StdioClientTransport({
    command: entry ? process.execPath : launcher, args: [...(entry ? [resolve(entry)] : [])], cwd: "/tmp",
    env: { HOME: home, PATH: `${home}/bin:${process.env.PATH}` },
  }));
  const { tools } = await client.listTools();
  expect(tools.every(tool => tool.annotations?.destructiveHint === false)).toBe(true);
  const listed = await call("host");
  expect(listed).toContain("local");
  expect(listed).toContain("Auto-loaded home config rule.");
});
