/** Public input schemas shared by MCP registration, documentation, and tests. */
import { z } from "zod";
import { cleanString, hostField, portField, userField } from "../config";

export type ContractOptions = {
  local?: boolean;
  profile?: boolean;
};

const workspaceId = z.string()
  .refine((value) => /^ws_[a-f0-9]{8}$/.test(value), "Use a workspace_id returned by workspace_open");

const taskId = z.string()
  .refine((value) => /^task_[a-f0-9]{8}$/.test(value), "Use a task_id returned by bash or transfer");

const hostOrConnectionTarget = hostField.refine(
  (value) => !/^(?:ws|task)_[a-fA-F0-9]{8}$/.test(value) && (!/^conn_[a-fA-F0-9]{8}$/.test(value) || /^conn_[a-f0-9]{8}$/.test(value)),
  "Use a host name (e.g. dev-server or local) or conn_ handle",
);

function targetField(local: boolean) {
  const hostExamples = local ? 'OpenSSH host name or "local"' : "OpenSSH host name";
  return hostField.refine(
    (value) =>
      !/^task_[a-fA-F0-9]{8}$/.test(value) &&
      (!/^ws_[a-fA-F0-9]{8}$/.test(value) || /^ws_[a-f0-9]{8}$/.test(value)) &&
      (!/^conn_[a-fA-F0-9]{8}$/.test(value) || /^conn_[a-f0-9]{8}$/.test(value)),
    "Use a workspace_id, host name, or conn_ handle",
  ).describe(`ws_... from workspace_open, ${hostExamples} (connects lazily), or conn_....`);
}

const waitSecondsDescription = "Seconds to wait in foreground; 0 or expiry continues in background and returns task_id.";

function buildHostContracts({ local = false, profile = false }: ContractOptions = {}) {
  const connectTargets = local ? 'OpenSSH host/IP or "local"' : "OpenSSH host or IP";
  const rereadDescription = profile
    ? 'Re-deliver personal rules and skills ("list" only).'
    : '"list" only (keep false).';
  const hostSchema = z.strictObject({
    action: z.enum(["list", "connect", "close"]).default("list"),
    target: hostOrConnectionTarget.optional().describe(
      `"connect": ${connectTargets} (pass user separately, never user@host or conn_...). "close": host or conn_.... Omit for "list".`,
    ),
    user: userField.optional().describe('SSH login user ("connect" only).'),
    port: portField.optional().describe('SSH port ("connect" only).'),
    timeout_seconds: z.number().min(1).max(180).optional().describe('Connect timeout seconds, default 60 ("connect" only).'),
    reread_profile: z.boolean().default(false).describe(rereadDescription),
  }).refine((value) => {
    if (value.action === "list") {
      return value.target === undefined && value.user === undefined && value.port === undefined && value.timeout_seconds === undefined;
    }
    if (value.action === "connect") {
      return value.target !== undefined && !/^conn_[a-f0-9]{8}$/.test(value.target) && !value.reread_profile;
    }
    return value.target !== undefined && value.user === undefined && value.port === undefined &&
      value.timeout_seconds === undefined && !value.reread_profile;
  }, "list accepts only reread_profile; connect requires target (host name/IP, not conn_...) with reread_profile=false; close accepts only target (host or conn_...) with reread_profile=false");
  return { host: { input: hostSchema } };
}

function buildCommandContracts({ local = false }: ContractOptions = {}) {
  const anyTarget = targetField(local);
  const taskSchema = z.strictObject({
    action: z.enum(["output", "stop", "list"]),
    task_id: taskId.optional().describe('task_... handle from bash or transfer (required for "output" and "stop"; omit for "list").'),
    target: anyTarget.optional().describe('"list" only: filter to one ws_..., host, or conn_....'),
    wait_seconds: z.union([z.literal(-1), z.number().min(0).max(300)]).optional().describe(
      '"output" only: -1 waits until finish, 0 polls now, or seconds to wait (default 30).',
    ),
  }).refine((value) => {
    if (value.action === "output") return value.task_id !== undefined && value.target === undefined;
    if (value.action === "stop") return value.task_id !== undefined && value.target === undefined && value.wait_seconds === undefined;
    return value.task_id === undefined && value.wait_seconds === undefined;
  }, "output requires task_id (omit target); stop requires task_id (omit target and wait_seconds); list accepts only optional target (omit task_id and wait_seconds)");

  return {
    bash: {
      input: z.strictObject({
        target: anyTarget,
        command: cleanString.max(131072).describe(
          "Bash command. Use cwd for the initial directory instead of leading cd; inline needed env vars.",
        ),
        cwd: cleanString.max(4096).optional().describe(
          "Initial directory on target (defaults to workspace root for ws_..., or target HOME).",
        ),
        run_in_background: z.boolean().default(false),
        wait_seconds: z.number().min(0).max(600).default(120).describe(waitSecondsDescription),
      }),
    },
    task: { input: taskSchema },
  };
}

function buildWorkspaceContracts({ local = false, profile = false }: ContractOptions = {}) {
  const openTargetDescription = local
    ? 'OpenSSH host name, "local", or conn_... (never user@host or ws_...).'
    : "OpenSSH host name or conn_... (never user@host or ws_...).";
  const rereadRulesDescription = profile
    ? "Re-deliver root AGENTS.md and personal rules, and reset rule history."
    : "Re-deliver root AGENTS.md and reset rule history.";
  const skillTargetDescription = profile
    ? "ws_... from workspace_open for a project skill; omit for a personal skill."
    : "Required ws_... handle from workspace_open.";

  return {
    workspace_open: {
      input: z.strictObject({
        target: hostOrConnectionTarget.describe(openTargetDescription),
        path: cleanString.max(4096).describe(
          "Existing project directory on target (absolute, ~/..., or relative to target HOME).",
        ),
        reread_rules: z.boolean().default(false).describe(rereadRulesDescription),
        skill_directories: z.array(cleanString.max(4096)).max(16).default([".agents/skills", ".claude/skills"]).describe(
          "Skill directories from workspace root (absolute or ~/ allowed; [] disables).",
        ),
      }),
    },
    skill_read: {
      input: z.strictObject({
        target: workspaceId.optional().describe(skillTargetDescription),
        skill_name: cleanString.max(65536).describe("Exact skill name from the catalog."),
        resource: cleanString.max(4096).default("SKILL.md").describe(
          "Relative UTF-8 file path inside the skill directory.",
        ),
      }),
    },
  };
}

export const hostContracts = buildHostContracts();

/** Text results deliberately have no structured output schema. */
export const commandContracts = buildCommandContracts();

export const workspaceContracts = buildWorkspaceContracts();

const filePath = cleanString.max(4096).describe(
  "Path on target (relative to workspace root for ws_..., or target HOME otherwise).",
);
const hash = z.string().refine((value) => /^[a-f0-9]{64}$/.test(value), "Use a lowercase hex SHA-256").optional();

/** Define every tool input once, using the configured file limit and active capability switches. */
export function createToolContracts(maxFileBytes: number, options: ContractOptions = {}) {
  const anyTarget = targetField(options.local ?? false);
  return {
    ...buildHostContracts(options),
    ...buildWorkspaceContracts(options),
    ...buildCommandContracts(options),
    read_file: {
      input: z.strictObject({
        target: anyTarget,
        file_path: filePath,
        offset: z.number().int().min(1).optional().describe("1-based start line (default 1)."),
        limit: z.number().int().min(1).optional().describe("Max lines to return (default 2000)."),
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
        local_path: cleanString.max(4096).describe("Absolute file path on the MCP server host."),
        remote_path: cleanString.max(4096).describe("File path on target (absolute, ~/..., or relative to cwd / workspace root / HOME)."),
        cwd: cleanString.max(4096).optional().describe("Target base directory for relative remote_path (defaults to workspace root or HOME)."),
        overwrite: z.boolean().default(false),
        expected_sha256: hash.describe('Expected target SHA-256 hex for conflict-checked upload ("upload" only).'),
        wait_seconds: z.number().min(0).max(600).default(120).describe(waitSecondsDescription),
      }).refine((value) => value.direction === "upload" || value.expected_sha256 === undefined,
        "expected_sha256 is only supported for upload"),
    },
  };
}
