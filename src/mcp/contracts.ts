/** Public input schemas shared by MCP registration, documentation, and tests. */
import { z } from "zod";
import { cleanString, hostField, portField, userField } from "../config";

const workspaceId = z.string()
  .refine((value) => /^ws_[a-f0-9]{8}$/.test(value), "Use a workspace_id returned by workspace_open");

const taskId = z.string()
  .refine((value) => /^task_[a-f0-9]{8}$/.test(value), "Use a task_id returned by bash or transfer");

const hostOrConnectionTarget = hostField.refine(
  (value) => !/^(?:ws|task)_[a-fA-F0-9]{8}$/.test(value) && (!/^conn_[a-fA-F0-9]{8}$/.test(value) || /^conn_[a-f0-9]{8}$/.test(value)),
  "Use a host name (e.g. dev-server or local) or conn_ handle",
);

const anyTarget = hostField.refine(
  (value) =>
    !/^task_[a-fA-F0-9]{8}$/.test(value) &&
    (!/^ws_[a-fA-F0-9]{8}$/.test(value) || /^ws_[a-f0-9]{8}$/.test(value)) &&
    (!/^conn_[a-fA-F0-9]{8}$/.test(value) || /^conn_[a-f0-9]{8}$/.test(value)),
  "Use a workspace_id, host name, or conn_ handle",
).describe("ws_..., host name, or conn_...");

const hostSchema = z.strictObject({
  action: z.enum(["list", "connect", "close"]).default("list"),
  target: hostOrConnectionTarget.optional().describe("Host to connect, or host / conn_... to close."),
  user: userField.optional(),
  port: portField.optional(),
  timeout_seconds: z.number().min(1).max(180).optional().describe("Connect timeout seconds (default 60)."),
  reread_profile: z.boolean().default(false).describe("Re-deliver personal rules and skills (list only)."),
}).refine((value) => {
  if (value.action === "list") {
    return value.target === undefined && value.user === undefined && value.port === undefined && value.timeout_seconds === undefined;
  }
  if (value.action === "connect") {
    return value.target !== undefined && !/^conn_[a-f0-9]{8}$/.test(value.target) && !value.reread_profile;
  }
  return value.target !== undefined && value.user === undefined && value.port === undefined &&
    value.timeout_seconds === undefined && !value.reread_profile;
}, "Provide valid arguments for the selected host action");

const taskSchema = z.strictObject({
  action: z.enum(["output", "stop", "list"]),
  task_id: taskId.optional(),
  target: anyTarget.optional().describe("Filter list to one target."),
  wait_seconds: z.union([z.literal(-1), z.number().min(0).max(300)]).optional()
    .describe("output only: -1 waits until finish, 0 queries now (default 30)."),
}).refine((value) => {
  if (value.action === "output") return value.task_id !== undefined && value.target === undefined;
  if (value.action === "stop") return value.task_id !== undefined && value.target === undefined && value.wait_seconds === undefined;
  return value.task_id === undefined && value.wait_seconds === undefined;
}, "Provide valid arguments for the selected task action");

export const hostContracts = {
  host: { input: hostSchema },
};

/** Text results deliberately have no structured output schema. */
export const commandContracts = {
  bash: {
    input: z.strictObject({
      target: anyTarget,
      command: cleanString.max(131072),
      cwd: cleanString.max(4096).optional().describe("Working directory; defaults to workspace root or HOME."),
      run_in_background: z.boolean().default(false),
      wait_seconds: z.number().min(0).max(600).default(120),
    }),
  },
  task: { input: taskSchema },
};

export const workspaceContracts = {
  workspace_open: {
    input: z.strictObject({
      target: hostOrConnectionTarget.describe("Host name or conn_...; connects lazily."),
      path: cleanString.max(4096).describe("Existing project directory on target."),
      reread_rules: z.boolean().default(false).describe("Re-deliver root AGENTS.md (and personal rules) and reset rule history."),
      skill_directories: z.array(cleanString.max(4096)).max(16).default([".agents/skills", ".claude/skills"])
        .describe("Skill dirs resolved once from workspace root (absolute or ~/ allowed; [] disables)."),
    }),
  },
  skill_read: {
    input: z.strictObject({
      target: workspaceId.optional().describe("Workspace ID for project skills; omit for personal skills."),
      skill_name: cleanString.max(65536).describe("Exact name from the catalog."),
      resource: cleanString.max(4096).default("SKILL.md").describe("Relative UTF-8 resource inside the skill dir."),
    }),
  },
};

const filePath = cleanString.max(4096);
const hash = z.string().refine((value) => /^[a-f0-9]{64}$/.test(value), "Use a lowercase hex SHA-256").optional();

/** Define every tool input once, using the configured file limit for text mutations. */
export function createToolContracts(maxFileBytes: number) {
  return {
    ...hostContracts,
    ...workspaceContracts,
    ...commandContracts,
    read_file: {
      input: z.strictObject({
        target: anyTarget,
        file_path: filePath,
        offset: z.number().int().min(1).optional().describe("1-based start line (default 1)."),
        limit: z.number().int().min(1).optional().describe("Max lines (default 2000)."),
      }),
    },
    write_file: {
      input: z.strictObject({
        target: anyTarget,
        file_path: filePath,
        content: z.string().max(maxFileBytes),
      }),
    },
    edit_file: {
      input: z.strictObject({
        target: anyTarget,
        file_path: filePath,
        old_string: cleanString.max(maxFileBytes),
        new_string: z.string().max(maxFileBytes),
        replace_all: z.boolean().default(false),
      }),
    },
    transfer: {
      input: z.strictObject({
        target: anyTarget,
        direction: z.enum(["upload", "download"]),
        local_path: cleanString.max(4096).describe("Absolute path on the MCP host."),
        remote_path: cleanString.max(4096).describe("Path on target (absolute, ~/, or relative to cwd)."),
        cwd: cleanString.max(4096).optional(),
        overwrite: z.boolean().default(false),
        expected_sha256: hash.describe("Expected target SHA-256 hex (upload only)."),
        wait_seconds: z.number().min(0).max(600).default(120),
      }).refine((value) => value.direction === "upload" || value.expected_sha256 === undefined,
        "expected_sha256 is only supported for upload"),
    },
  };
}
