/** Keep public schemas, executable documentation examples, and generated field tables aligned. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client, InMemoryTransport, type Tool } from "@modelcontextprotocol/client";
import { z } from "zod";
import { configSchema } from "../src/config";
import { commandContracts, createToolContracts, hostContracts, workspaceContracts } from "../src/mcp/contracts";
import { errorText, ToolError } from "../src/errors";
import * as format from "../src/mcp/operation-text";
import { createServer } from "../src/mcp/server";
import { Runtime } from "../src/runtime";
import { contextText, skillText } from "../src/workspaces/text";
import type { WorkspaceContext } from "../src/workspaces/types";

const config = configSchema.parse({});
const toolContracts = createToolContracts(config.maxFileBytes);
const runtime = new Runtime(config);
const client = new Client({ name: "neverssh-contract-test", version: "1.0.0" });
let tools: Tool[];
const targetedRequests = [
  { name: "bash", args: { command: "true" } },
  { name: "read_file", args: { file_path: "src/main.ts" } },
  { name: "write_file", args: { file_path: "src/main.ts", content: "" } },
  { name: "edit_file", args: { file_path: "src/main.ts", old_string: "old", new_string: "new" } },
  { name: "transfer", args: { direction: "upload", local_path: "/tmp/in", remote_path: "assets/in" } },
] as const;

beforeAll(async () => {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await createServer(runtime).connect(remote);
  await client.connect(local);
  tools = (await client.listTools()).tools;
});

afterAll(async () => {
  await client.close();
  await runtime.close();
});

test("documentation field tables are generated from the registered MCP contracts", () => {
  const result = Bun.spawnSync([process.execPath, "run", "scripts/sync-interface-docs.ts", "--check"], { stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("interface document covers every registered v1.0 tool", async () => {
  const source = await Bun.file(new URL("../docs/interfaces.md", import.meta.url)).text();
  const headings = source.split(/^## /m).slice(1).map((section) => section.slice(0, section.indexOf("\n")));
  expect(Object.keys(toolContracts).sort()).toEqual(tools.map(({ name }) => name).sort());
  expect(Object.keys(toolContracts)).toHaveLength(9);
  for (const { name, outputSchema } of tools) {
    expect(name.startsWith("ssh_"), name).toBe(false);
    expect(headings.filter((heading) => heading === name), name).toHaveLength(1);
    expect(outputSchema, name).toBeUndefined();
  }
});

test("targeted operations accept workspace, host, or conn_ target and retain strict portable schemas", () => {
  for (const { name, args } of targetedRequests) {
    const input = toolContracts[name].input;
    expect(input.safeParse({ ...args, target: "dev-server" }).success, name).toBe(true);
    expect(input.safeParse({ ...args, target: "local" }).success, name).toBe(true);
    expect(input.safeParse({ ...args, target: "conn_1234abcd" }).success, name).toBe(true);
    expect(input.safeParse({ ...args, target: "ws_abcd1234" }).success, name).toBe(true);
    expect(input.safeParse(args).success, name).toBe(false);
    expect(input.safeParse({ ...args, target: "task_abcd1234" }).success, name).toBe(false);
    expect(input.safeParse({ ...args, target: "ws_ABCD1234" }).success, name).toBe(false);
    expect(input.safeParse({ ...args, target: "conn_ABCD1234" }).success, name).toBe(false);
    expect(input.safeParse({ ...args, target: "ws_abcd1234", connection_id: "1234abcd" }).success, name).toBe(false);
    expect(input.safeParse({ ...args, target: "ws_abcd1234", workspace_id: "ws_abcd1234" }).success, name).toBe(false);
    expect(input.safeParse({ ...args, target: "ws_abcd1234", workspace_rules_ack: "1a".repeat(32) }).success, name).toBe(false);
  }
  for (const { name, inputSchema } of tools) {
    expect(inputSchema.type, name).toBe("object");
    expect(JSON.stringify(inputSchema), name).not.toMatch(/"pattern"\s*:/);
    expect(inputSchema.additionalProperties, name).toBe(false);
  }
});

test("MCP rejects unknown handles and disabled personal skills cleanly with text-only errors", async () => {
  for (const { name, args, code } of [
    { name: "workspace_open", args: { target: "conn_1234abcd", path: "/srv/app" }, code: "CONNECTION_NOT_FOUND" },
    { name: "skill_read", args: { target: "ws_abcd1234", skill_name: "testing" }, code: "WORKSPACE_NOT_FOUND" },
    { name: "skill_read", args: { skill_name: "review" }, code: "PROFILE_DISABLED" },
    { name: "host", args: { action: "close", target: "conn_1234abcd" }, code: "CONNECTION_NOT_FOUND" },
  ]) {
    const response = await client.callTool({ name, arguments: args });
    expect(response.isError, name).toBe(true);
    expect(response.structuredContent, name).toBeUndefined();
    expect(response.content.every((item) => item.type === "text"), name).toBe(true);
    expect(response.content.map((item) => item.type === "text" ? item.text : "").join("\n"), name).toMatch(new RegExp(`^Error: ${code}\\n`));
  }
});

test("workspace and skill contracts validate handles, defaults, bounded lists, and unknown fields", () => {
  const open = workspaceContracts.workspace_open.input;
  const read = workspaceContracts.skill_read.input;
  expect(open.parse({ target: "dev-server", path: "/srv/app" })).toEqual({
    target: "dev-server", path: "/srv/app", reread_rules: false, skill_directories: [".agents/skills", ".claude/skills"],
  });
  expect(open.safeParse({ target: "conn_1234abcd", path: "/srv/app", skill_directories: [] }).success).toBe(true);
  expect(open.safeParse({ target: "ws_abcd1234", path: "/srv/app" }).success).toBe(false);
  expect(open.safeParse({ target: "dev-server", path: "/srv/app", skill_directories: Array(17).fill("skills") }).success).toBe(false);
  const projectSkill = { target: "ws_abcd1234", skill_name: "testing" };
  expect(read.parse(projectSkill)).toEqual({ ...projectSkill, resource: "SKILL.md" });
  expect(read.parse({ skill_name: "review" })).toEqual({ skill_name: "review", resource: "SKILL.md" });
  expect(read.safeParse({ ...projectSkill, resource: "references/checks.md" }).success).toBe(true);
  expect(read.safeParse({ ...projectSkill, resource: "" }).success).toBe(false);
  expect(read.safeParse({ ...projectSkill, skill_name: "" }).success).toBe(false);
  expect(read.safeParse({ ...projectSkill, skill_name: "x".repeat(65537) }).success).toBe(false);
  expect(read.safeParse({ ...projectSkill, skill_name: "shared@testing" }).success).toBe(true);
  expect(read.safeParse({ ...projectSkill, execute: true }).success).toBe(false);
  for (const target of ["dev-server", "conn_1234abcd", "ws_ABCD1234", "task_abcd1234"]) {
    expect(read.safeParse({ skill_name: "testing", target }).success).toBe(false);
  }
});

test("all documented requests validate against registered inputs and results use readable text", async () => {
  const source = await Bun.file(new URL("../docs/interfaces.md", import.meta.url)).text();
  expect(source.match(/^# /gm)).toHaveLength(1);
  expect(source).not.toMatch(/<!-{2}/);
  const sections = source.split(/^## /m).slice(1);
  for (const { name, inputSchema } of tools) {
    const input = z.fromJSONSchema(inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
    const contract = toolContracts[name as keyof typeof toolContracts];
    const matches = sections.filter((section) => section.startsWith(`${name}\n`));
    expect(matches, name).toHaveLength(1);
    const examples = matches[0]!.split(/^#### /m).slice(1);
    let inputs = 0;
    let outputs = 0;
    for (const example of examples) {
      const heading = example.slice(0, example.indexOf("\n"));
      if (heading.startsWith("请求")) {
        const json = /^\x60\x60\x60json\n([\s\S]*?)\x60\x60\x60/m.exec(example);
        expect(json, name).not.toBeNull();
        const args = JSON.parse(json![1]!);
        expect(input.safeParse(args).success, name).toBe(true);
        expect(contract.input.safeParse(args).success, name).toBe(true);
        inputs++;
      } else if (heading.startsWith("返回")) {
        expect(example, name).not.toMatch(/^\x60\x60\x60json$/m);
        const text = /^\x60\x60\x60text\n([\s\S]*?)\x60\x60\x60/m.exec(example)?.[1];
        expect(text, name).toBeDefined();
        expect(text!.trim().length, name).toBeGreaterThan(0);
        outputs++;
      }
    }
    expect(inputs, name).toBeGreaterThan(0);
    expect(outputs, name).toBeGreaterThan(0);
  }
  const errors = sections.find((section) => section.startsWith("错误返回\n"))!;
  expect(errors).not.toMatch(/^\x60\x60\x60json$/m);
  const text = /^\x60\x60\x60text\n([\s\S]*?)\x60\x60\x60/m.exec(errors)?.[1];
  expect(text?.trimEnd()).toBe(errorText(new ToolError("TASK_NOT_FOUND", "Task does not exist in this MCP instance")));
});

test("file input limits follow the configured byte budget without weakening strict contracts", () => {
  const contracts = createToolContracts(1024);
  const file = { target: "dev-server", file_path: "/srv/app/file.txt" };
  expect(contracts.write_file.input.safeParse({ ...file, content: "x".repeat(1024) }).success).toBe(true);
  expect(contracts.write_file.input.safeParse({ ...file, content: "x".repeat(1025) }).success).toBe(false);
  const edit = { ...file, old_string: "x", new_string: "y" };
  for (const field of ["old_string", "new_string"]) {
    expect(contracts.edit_file.input.safeParse({ ...edit, [field]: "x".repeat(1024) }).success).toBe(true);
    expect(contracts.edit_file.input.safeParse({ ...edit, [field]: "x".repeat(1025) }).success).toBe(false);
  }
  expect(contracts.write_file.input.safeParse({ ...file, content: "", overwrite: true }).success).toBe(false);
  expect(contracts.edit_file.input.safeParse({ ...edit, old_string: "" }).success).toBe(false);
  expect(contracts.edit_file.input.safeParse({ ...edit, old_string: "\0" }).success).toBe(false);
  expect(contracts.transfer.input.safeParse({
    target: "dev-server", direction: "upload", local_path: "/tmp/in", remote_path: "/srv/out", expected_sha256: "a".repeat(64),
  }).success).toBe(true);
  expect(contracts.transfer.input.safeParse({
    target: "dev-server", direction: "upload", local_path: "/tmp/in", remote_path: "/srv/out", expected_sha256: "A".repeat(64),
  }).success).toBe(false);
  expect(contracts.transfer.input.safeParse({
    target: "dev-server", direction: "download", local_path: "/tmp/out", remote_path: "/srv/in", expected_sha256: "a".repeat(64),
  }).success).toBe(false);
});

test("registered file inputs honor a non-default maxFileBytes budget", async () => {
  const customRuntime = new Runtime(configSchema.parse({ maxFileBytes: 1024 }));
  const customClient = new Client({ name: "neverssh-file-limit-test", version: "1.0.0" });
  try {
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await createServer(customRuntime).connect(remote);
    await customClient.connect(local);
    const listed = (await customClient.listTools()).tools;
    for (const [name, field] of [
      ["write_file", "content"], ["edit_file", "old_string"], ["edit_file", "new_string"],
    ] as const) {
      const tool = listed.find((entry) => entry.name === name)!;
      const input = z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
      const args = { target: "dev-server", file_path: "/srv/file.txt", ...(name === "edit_file" ? { old_string: "x", new_string: "y" } : {}) };
      expect(input.safeParse({ ...args, [field]: "x".repeat(1024) }).success, `${name}.${field}`).toBe(true);
      expect(input.safeParse({ ...args, [field]: "x".repeat(1025) }).success, `${name}.${field}`).toBe(false);
    }
  } finally {
    await customClient.close();
    await customRuntime.close();
  }
});

test("host, file, transfer, workspace, and skill return examples match their formatters", async () => {
  const source = await Bun.file(new URL("../docs/interfaces.md", import.meta.url)).text();
  const sha256 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const base: WorkspaceContext = {
    workspace_id: "ws_b8e3a160", connection_id: "conn_7a2c9d4f", execution: "remote", root: "/srv/app", paths: ["/srv/app"],
    instructions: [], rule_scopes: ["/srv/app"], skills: [], project_files: [], git: null, warnings: [],
  };
  const examples: Record<string, string[]> = {
    host: [
      format.hostListText([
        { kind: "host", host: "dev-server", status: "available" },
        { kind: "host", host: "build-server", status: "connected", connection_id: "conn_7a2c9d4f", user: "developer", port: 2222 },
      ]),
      format.connectText({ connection_id: "conn_7a2c9d4f", host: "dev-server", user: "developer", port: 2222, direct_host: false }),
      format.closeText({ connection_id: "conn_7a2c9d4f", remote_cleanup: "confirmed" }),
    ],
    workspace_open: [contextText(base, { updated: base.instructions, removed: [] })],
    skill_read: [skillText({
      workspace_id: base.workspace_id, name: "testing",
      path: "/srv/app/.agents/skills/testing/SKILL.md", directory: "/srv/app/.agents/skills/testing", execution: "remote",
      sha256: "8106f68136f6187738e3ecb429a8c94e31ed763e9dd40cf57ef7e64aa5421504",
      content: "---\nname: testing\ndescription: Run project checks.\n---\nRead references/checks.md before running tests.\n",
      resources: ["SKILL.md", "references/checks.md"], warnings: [],
    })],
    read_file: [format.readText({ content: 'import { createServer } from "node:http";\n\n', startLine: 1, totalLines: 2 })],
    write_file: [format.writeText({ path: "/srv/app/notes.txt", created: true })],
    edit_file: [format.editText({
      path: "/srv/app/notes.txt", replacements: 1, preview: { lines: [{ line: 1, text: "world" }], truncated: false },
    })],
    transfer: [
      format.uploadText({ path: "/srv/app/assets/logo.png", localPath: "/Users/me/transfer/logo.png", bytesWritten: 2048, sha256 }),
      format.downloadText({ path: "/srv/app/build/app.tar.gz", localPath: "/Users/me/transfer/app.tar.gz", size: 4096, sha256 }),
    ],
  };
  for (const [name, expectedList] of Object.entries(examples)) {
    const section = source.split(/^## /m).find((entry) => entry.startsWith(`${name}\n`))!;
    const blocks = section.split(/^#### 返回[^\n]*\n/m).slice(1);
    expect(blocks.length, name).toBeGreaterThanOrEqual(expectedList.length);
    for (let index = 0; index < expectedList.length; index++) {
      const text = /^\x60\x60\x60text\n([\s\S]*?)\x60\x60\x60/m.exec(blocks[index]!)?.[1];
      expect(text, `${name}[${index}]`).toBe(expectedList[index] + "\n");
    }
  }
});

test("host, bash, and task contracts enforce action-specific arguments and wait caps", () => {
  const host = hostContracts.host.input;
  expect(host.parse({})).toEqual({ action: "list", reread_profile: false });
  expect(host.parse({ action: "list", reread_profile: true })).toEqual({ action: "list", reread_profile: true });
  expect(host.safeParse({ action: "list", target: "dev" }).success).toBe(false);
  expect(host.parse({ action: "connect", target: "dev" })).toEqual({ action: "connect", target: "dev", reread_profile: false });
  expect(host.safeParse({ action: "connect", target: "::1", timeout_seconds: 1.5 }).success).toBe(true);
  expect(host.safeParse({ action: "connect", target: "conn_1234abcd" }).success).toBe(false);
  expect(host.safeParse({ action: "connect" }).success).toBe(false);
  expect(host.parse({ action: "close", target: "conn_1234abcd" })).toEqual({ action: "close", target: "conn_1234abcd", reread_profile: false });
  expect(host.parse({ action: "close", target: "dev" })).toEqual({ action: "close", target: "dev", reread_profile: false });
  expect(host.safeParse({ action: "close" }).success).toBe(false);
  expect(host.safeParse({ action: "close", target: "dev", user: "root" }).success).toBe(false);

  const bash = commandContracts.bash.input;
  expect(bash.parse({ target: "dev", command: "make test" })).toEqual({
    target: "dev", command: "make test", run_in_background: false, wait_seconds: 120,
  });
  for (const option of [{ timeout_seconds: 600 }, { wait_ms: 0 }, { env: { CI: "1" } }, { wait_seconds: -1 }]) {
    expect(bash.safeParse({ target: "dev", command: "true", ...option }).success).toBe(false);
  }

  const task = commandContracts.task.input;
  expect(task.parse({ action: "output", task_id: "task_abcd1234" })).toEqual({ action: "output", task_id: "task_abcd1234" });
  expect(task.parse({ action: "output", task_id: "task_abcd1234", wait_seconds: -1 })).toEqual({
    action: "output", task_id: "task_abcd1234", wait_seconds: -1,
  });
  expect(task.safeParse({ action: "output", task_id: "task_abcd1234", target: "dev" }).success).toBe(false);
  expect(task.safeParse({ action: "stop", task_id: "task_abcd1234" }).success).toBe(true);
  expect(task.safeParse({ action: "stop", task_id: "task_abcd1234", wait_seconds: 10 }).success).toBe(false);
  expect(task.safeParse({ action: "list" }).success).toBe(true);
  expect(task.safeParse({ action: "list", target: "dev" }).success).toBe(true);
  expect(task.safeParse({ action: "list", task_id: "task_abcd1234" }).success).toBe(false);
  for (const task_id of ["abcd1234", "conn_1234abcd", "task_ABCD1234"]) {
    expect(task.safeParse({ action: "stop", task_id }).success).toBe(false);
  }

  const waitCases = [
    { schema: bash, max: 600, args: { target: "dev", command: "true" } },
    { schema: toolContracts.transfer.input, max: 600, args: { target: "dev", direction: "upload", local_path: "/tmp/in", remote_path: "in" } },
    { schema: task, max: 300, args: { action: "output", task_id: "task_abcd1234" } },
  ];
  for (const { schema, args, max } of waitCases) {
    for (const wait_seconds of [0, 0.5, 120, max - 0.5, max]) {
      expect(schema.safeParse({ ...args, wait_seconds }).success).toBe(true);
    }
    for (const wait_seconds of [-2, -1.1, -0.1, max + 0.1, Infinity, NaN]) {
      expect(schema.safeParse({ ...args, wait_seconds }).success).toBe(false);
    }
  }
});

test("tool and parameter descriptions stay minimal, non-leaky, and aligned with local and profile switches", async () => {
  for (const enableLocal of [false, true]) {
    for (const enableProfile of [false, true]) {
      const modeLabel = `local=${enableLocal}, profile=${enableProfile}`;
      const modeRuntime = new Runtime(configSchema.parse({ local: enableLocal, profile: enableProfile }));
      const modeClient = new Client({ name: "neverssh-switch-contract-test", version: "1.0.0" });
      try {
        const [localSide, remoteSide] = InMemoryTransport.createLinkedPair();
        await createServer(modeRuntime).connect(remoteSide);
        await modeClient.connect(localSide);

        const instructions = modeClient.getInstructions() ?? "";
        expect(instructions.split("\n")[0]!.length, modeLabel).toBeLessThanOrEqual(250);
        expect(instructions.includes('"local"'), modeLabel).toBe(enableLocal);
        expect(instructions.includes("personal skills"), modeLabel).toBe(enableProfile);
        expect(instructions.includes("~/.neverssh"), modeLabel).toBe(false);
        expect(instructions, modeLabel).toContain("attaches new cwd rules after running");
        expect(instructions, modeLabel).toContain('task(action="output", task_id, wait_seconds=-1)');

        const modeTools = (await modeClient.listTools()).tools;
        for (const tool of modeTools) {
          expect(tool.description?.trim().length ?? 0, `${modeLabel} ${tool.name}`).toBeGreaterThan(20);
          expect(tool.description?.includes("~/.neverssh"), `${modeLabel} ${tool.name}`).toBe(false);
          if (!enableLocal) expect(tool.description, `${modeLabel} ${tool.name}`).not.toContain('"local"');
          if (!enableProfile) expect(tool.description, `${modeLabel} ${tool.name}`).not.toContain("personal");
          const properties = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
          for (const [field, property] of Object.entries(properties)) {
            expect(property.description?.includes("~/.neverssh") ?? false, `${modeLabel} ${tool.name}.${field}`).toBe(false);
            if (!enableLocal) expect(property.description ?? "", `${modeLabel} ${tool.name}.${field}`).not.toContain('"local"');
            if (!enableProfile) expect(property.description ?? "", `${modeLabel} ${tool.name}.${field}`).not.toContain("personal");
          }
        }

        const byName = (name: string) => modeTools.find((entry) => entry.name === name)!;
        expect(byName("host").description?.includes('"local"'), modeLabel).toBe(enableLocal);
        expect(byName("host").description, modeLabel).toContain("timeout");
        expect(byName("host").description, modeLabel).toContain("stop its tasks");
        expect(byName("skill_read").description?.includes("personal"), modeLabel).toBe(enableProfile);
        expect(byName("skill_read").description, modeLabel).not.toContain("remote OpenSSH workspace");
        expect(byName("task").description, modeLabel).toContain("unread output");
        expect(byName("transfer").description, modeLabel).toContain("MCP server host");
        expect(byName("transfer").description, modeLabel).not.toContain("MCP client");

        const propsOf = (name: string) => byName(name).inputSchema.properties as Record<string, { description?: string }>;
        expect(propsOf("skill_read").target?.description?.includes("omit"), modeLabel).toBe(enableProfile);
        expect(propsOf("skill_read").target?.description?.startsWith("Required "), modeLabel).toBe(!enableProfile);
        expect(propsOf("bash").command?.description, modeLabel).toContain("Use cwd for the initial directory");
        expect(propsOf("bash").wait_seconds?.description, modeLabel).toContain("continues in background");
        expect(propsOf("task").task_id?.description, modeLabel).toContain('required for "output" and "stop"');
        expect(propsOf("read_file").file_path?.description, modeLabel).toContain("workspace root");
        expect(propsOf("transfer").local_path?.description, modeLabel).toContain("MCP server host");
      } finally {
        await modeClient.close();
        await modeRuntime.close();
      }
    }
  }
});
