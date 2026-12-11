/** Update input field tables while preserving handwritten text results and examples. */
import { z } from "zod";
import { configSchema } from "../src/config";
import { createToolContracts } from "../src/mcp/contracts";

const toolContracts = createToolContracts(configSchema.parse({}).maxFileBytes);

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  anyOf?: Schema[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
};

/** Describe caller-visible meaning here; types, defaults, and bounds come from the MCP schemas. */
const targetDescription = "工作区 ID（ws_...）、主机名（如 dev-server 或 local）或连接句柄（conn_...）；传入未连接的主机名时自动懒建连。";
const descriptions: Record<string, Record<string, string>> = {
  "host.input": {
    action: "操作类型：list 列出允许的主机与连接状态；connect 显式建连或重连；close 关闭连接并取消活动任务。",
    target: "connect 时填主机别名、主机名、IP 或 local；close 时填主机名或 conn_... 连接句柄。",
    user: "SSH 登录账号覆盖值（仅 connect）。省略时沿用本机 SSH 配置。",
    port: "SSH 端口覆盖值（仅 connect）。省略时沿用本机 SSH 配置。",
    timeout_seconds: "建连超时秒数，支持小数，默认 60（仅 connect）。",
    reread_profile: "为 true 时重新交付个人 AGENTS.md 和个人 skill 目录（仅 list，启用 profile 时有效）。",
  },
  "workspace_open.input": {
    target: "主机名（如 dev-server 或 local）或 conn_... 连接句柄；尚未连接时自动建连。",
    path: "目标主机上已存在的项目目录；支持绝对路径、~/ 和相对目标 HOME 的路径。",
    reread_rules: "为 true 时重新展示根目录 AGENTS.md（启用 profile 时同步刷新个人规则），并重置规则展示记录。",
    skill_directories: "替换默认项目 skill 搜索目录，从工作区根目录解析一次；默认 .agents/skills 和 .claude/skills。支持绝对路径和 ~/，空数组关闭发现。",
  },
  "skill_read.input": {
    target: "读取项目 skill 时填 workspace_open 返回的 ws_... 工作区 ID；启用 profile 时省略该字段读取个人 skill。",
    skill_name: "工作区或个人目录列出的 skill 名称，原样复制。",
    resource: "相对于所选 skill 目录的 UTF-8 文本资源路径；默认读取 SKILL.md，不执行脚本。",
  },
  "bash.input": {
    target: targetDescription,
    command: "交给目标主机 Bash 执行的命令。不允许 NUL；环境变量可直接写在命令中。",
    cwd: "本次命令的工作目录。工作区模式默认项目根目录，相对路径基于根目录；主机模式默认目标 HOME。",
    run_in_background: "启动确认后立即返回任务 ID；为 true 时不等待前台结束。",
    wait_seconds: "前台最多等待多少秒，支持小数。到期只交还控制权，原任务继续运行。0 表示启动后立即返回。",
  },
  "task.input": {
    action: "操作类型：output 查询/等待任务；stop 停止命令或取消传输；list 列出未读或活动任务。",
    task_id: "bash 或 transfer 返回的 task_ 加 8 位十六进制任务 ID（output 和 stop 必填）。",
    target: "仅列出该主机、连接或工作区的任务（仅 list，省略时列出全部）。",
    wait_seconds: "仅 output：设为 -1 等到任务结束，0 立即查询，默认 30 秒，支持小数。",
  },
  "read_file.input": {
    target: targetDescription,
    file_path: "目标文件路径；工作区模式相对项目根目录解析，主机模式相对目标 HOME 解析。",
    offset: "文本起始行号（从 1 开始），省略时从第 1 行开始。",
    limit: "最多读取的文本行数，省略时为 2000 行。",
  },
  "write_file.input": {
    target: targetDescription,
    file_path: "目标文件路径；工作区模式相对项目根目录解析，主机模式相对目标 HOME 解析。",
    content: "完整 UTF-8 文件内容；字符数上限随 maxFileBytes 配置，目标端另按 UTF-8 字节数校验。",
  },
  "edit_file.input": {
    target: targetDescription,
    file_path: "要编辑的目标文件；工作区模式相对项目根目录解析，主机模式相对目标 HOME 解析。",
    old_string: "要替换的原文；不能为空，且不能含 NUL。字符数上限随 maxFileBytes 配置。",
    new_string: "替换后的文本；字符数上限随 maxFileBytes 配置，结果另受目标文件字节上限约束。",
    replace_all: "为 true 时替换所有匹配；否则必须恰好匹配一次。",
  },
  "transfer.input": {
    target: targetDescription,
    direction: "传输方向：upload 从 MCP 宿主机 local_path 上传到 target 的 remote_path；download 反向下载。",
    local_path: "MCP 宿主机上的绝对文件路径；localTransferRoots 非空时必须位于其中一个目录内。",
    remote_path: "目标主机路径；支持绝对路径、~/ 和相对 cwd 的路径。",
    cwd: "目标主机工作目录；默认使用工作区根目录或目标 HOME，不影响 local_path。",
    overwrite: "显式允许覆盖已存在的目标文件。",
    expected_sha256: "期望的目标文件 SHA-256（小写十六进制，仅 upload 用于冲突检查）。",
    wait_seconds: "前台最多等待多少秒，支持小数。到期只返回任务 ID，传输继续。0 表示立即返回任务 ID。",
  },
};

/** Render ordinary type names and enum values without raw validation expressions. */
function displayType(schema: Schema): string {
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((value) => `\`${JSON.stringify(value)}\``).join(" / ");
  if (schema.anyOf) return schema.anyOf.map(displayType).join(" / ");
  if (schema.type === "array") return `${displayType(schema.items ?? {})}[]`;
  return Array.isArray(schema.type) ? schema.type.join(" / ") : schema.type ?? "object";
}

/** Express numeric and length constraints in words alongside the field's meaning. */
function displayBounds(schema: Schema): string {
  if (schema.minItems !== undefined && schema.maxItems !== undefined) return `包含 ${schema.minItems}～${schema.maxItems} 项。`;
  if (schema.maxItems !== undefined) return `最多 ${schema.maxItems} 项。`;
  const minimum = schema.minimum === Number.MIN_SAFE_INTEGER ? undefined : schema.minimum;
  const maximum = schema.maximum === Number.MAX_SAFE_INTEGER ? undefined : schema.maximum;
  if (minimum !== undefined && maximum !== undefined) {
    return `取值 ${minimum}～${maximum}。`;
  }
  if (minimum !== undefined) return `不小于 ${minimum}。`;
  if (maximum !== undefined) return `不大于 ${maximum}。`;
  if (schema.maxLength !== undefined && schema.minLength === schema.maxLength) return `长度为 ${schema.maxLength} 个字符。`;
  if (schema.maxLength !== undefined) return `最长 ${schema.maxLength} 个字符。`;
  return "";
}

/** Keep nested fields next to their containing array or object. */
function fieldRows(schema: Schema, block: string, prefix = ""): string[] {
  const rows: string[] = [];
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    const path = `${prefix}${name}`;
    const description = descriptions[block]?.[path];
    if (!description) throw new Error(`Missing documentation for ${block}.${path}`);
    const required = schema.required?.includes(name) ?? false;
    const meaning = `${description}${displayBounds(field)}`;
    const type = displayType(field);

    const fallback = field.default === undefined ? "无" : `\`${JSON.stringify(field.default)}\``;
    rows.push(`| \`${path}\` | ${type} | ${required ? "是" : "否"} | ${fallback} | ${meaning} |`);

    if (field.properties) rows.push(...fieldRows(field, block, `${path}.`));
    if (field.items?.properties) rows.push(...fieldRows(field.items, block, `${path}[].`));
  }
  return rows;
}

/** Generate a field table without changing the surrounding explanation or examples. */
function fieldTable(schema: Schema, block: string): string {
  if (!Object.keys(schema.properties ?? {}).length) return "无参数，传入 `{}`。";
  const header = ["| 参数 | 类型 | 必填 | 默认值 | 说明 |", "| --- | --- | --- | --- | --- |"];
  return [...header, ...fieldRows(schema, block)].join("\n");
}

/** Find one visible heading and stop at the next heading of the same or a higher level. */
function sectionRange(lines: string[], heading: string, start = 0, end = lines.length): { start: number; end: number } {
  const matches: number[] = [];
  for (let index = start; index < end; index++) {
    if (lines[index] === heading) matches.push(index);
  }
  if (matches.length !== 1) throw new Error(`Expected one heading: ${heading}`);

  const contentStart = matches[0]! + 1;
  const level = heading.indexOf(" ");
  let contentEnd = contentStart;
  for (; contentEnd < end; contentEnd++) {
    const nextHeading = /^(#{1,6}) /.exec(lines[contentEnd]!);
    if (nextHeading && nextHeading[1]!.length <= level) break;
  }
  return { start: contentStart, end: contentEnd };
}

/** Update only the schema description under the tool's visible parameter heading. */
function replaceTable(document: string, name: string, schema: Schema): string {
  const lines = document.split("\n");
  const block = `${name}.input`;
  let section = sectionRange(lines, `## ${name}`);
  section = sectionRange(lines, "### 参数", section.start, section.end);

  // Parameterless tools use a sentence in place of an empty field table.
  if (!Object.keys(schema.properties ?? {}).length) {
    lines.splice(section.start, section.end - section.start, "", fieldTable(schema, block), "");
    return lines.join("\n");
  }

  const tableStart = lines.findIndex((line, index) =>
    index >= section.start && index < section.end && line.startsWith("|"));
  if (tableStart < 0) throw new Error(`Missing field table for ${block}`);
  let tableEnd = tableStart;
  while (tableEnd < section.end && lines[tableEnd]!.startsWith("|")) tableEnd++;
  lines.splice(tableStart, tableEnd - tableStart, ...fieldTable(schema, block).split("\n"));
  return lines.join("\n");
}

const filename = new URL("../docs/interfaces.md", import.meta.url);
const source = await Bun.file(filename).text();
let expected = source;
for (const [name, contract] of Object.entries(toolContracts)) {
  const input = z.toJSONSchema(contract.input, { io: "input" }) as Schema;
  expected = replaceTable(expected, name, input);
}

if (process.argv.includes("--check")) {
  if (expected !== source) {
    console.error("Interface field tables are stale. Run bun run docs:sync.");
    process.exitCode = 1;
  }
} else {
  await Bun.write(filename, expected);
}
