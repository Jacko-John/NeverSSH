/** Load bounded personal rules and skills on the MCP host independently of any single connection. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Config } from "../config";
import { checkAbort, ToolError } from "../errors";
import { selectCatalogSkill, skillCatalog } from "./skills";
import type { ProfileRule, ProfileSnapshot, SkillRead, SkillSummary } from "./types";
import { within } from "./wire";
import { boundedEntries } from "./directory";

const RULE_BYTES = 65536;
const CONTEXT_BYTES = 131072;
const SKILL_COUNT = 128;
const RESOURCE_COUNT = 128;
const SCAN_ENTRIES = 512;
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

function digest(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function expandHome(value: string): string {
  const home = homedir();
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return resolve(value);
}

/** Read a bounded regular UTF-8 file from the MCP host without following pipes or oversized payloads. */
async function readBoundedUtf8(filename: string, limit: number): Promise<Buffer> {
  const handle = await open(filename, READ_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Expected a regular file");
    if (info.size > limit) throw new Error(`File exceeds ${limit} byte budget`);
    // A concurrent writer or virtual filesystem can supply more bytes than stat reported.
    const buffer = Buffer.allocUnsafe(limit + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) throw new Error(`File grew beyond ${limit} byte budget`);
    }
    const data = buffer.subarray(0, total);
    if (data.includes(0)) throw new Error("Binary file is not valid UTF-8 text");
    // Validate strict UTF-8 decoding.
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return Buffer.from(data);
  } finally {
    await handle.close();
  }
}

/** Read only bounded YAML frontmatter so large skill bodies stay unloaded until selected. */
async function readSkillFrontmatter(filename: string, limit: number): Promise<string> {
  const budget = Math.min(limit, RULE_BYTES);
  const handle = await open(filename, READ_FLAGS);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Expected a regular SKILL.md file");
    const buffer = Buffer.allocUnsafe(budget + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    const data = buffer.subarray(0, total);
    if (data.includes(0)) throw new Error("SKILL.md must be UTF-8 text");
    const lines: Buffer[] = [];
    let start = 0;
    for (let index = 0; index < data.length; index++) {
      if (data[index] === 0x0a) {
        lines.push(data.subarray(start, index + 1));
        start = index + 1;
      }
    }
    if (start < data.length) lines.push(data.subarray(start));
    const trimEnd = (line: Buffer) => line.toString("utf8").replace(/\r?\n$/, "").trimEnd();
    if (!lines.length || trimEnd(lines[0]!) !== "---") {
      throw new Error("SKILL.md must start with YAML frontmatter");
    }
    let consumed = lines[0]!.length;
    for (let index = 1; index < lines.length; index++) {
      consumed += lines[index]!.length;
      const trimmed = trimEnd(lines[index]!);
      if (trimmed === "---" || trimmed === "...") {
        if (consumed <= budget) {
          return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(lines.slice(1, index)));
        }
        break;
      }
    }
    throw new Error("SKILL.md frontmatter is missing its closing delimiter or exceeds the byte budget");
  } finally {
    await handle.close();
  }
}

async function listSkillResources(directory: string, warnings: string[]): Promise<string[]> {
  const resources: string[] = [];
  let scanned = 0;
  const directories = [directory, ...["references", "scripts", "assets"].map((name) => join(directory, name))];
  for (const current of directories) {
    const resolved = await realpath(current).catch(() => undefined);
    if (!resolved) continue;
    if (!within(directory, resolved)) {
      warnings.push(`Skill resource directory resolves outside the skill and was skipped: ${current}`);
      continue;
    }
    const entries = boundedEntries(resolved, warnings, SCAN_ENTRIES - scanned);
    for (const name of entries) {
      scanned++;
      const candidate = join(current, name);
      const filename = await realpath(candidate).catch(() => undefined);
      if (!filename) continue;
      if (!within(directory, filename)) {
        warnings.push(`Skill resource resolves outside the skill and was skipped: ${candidate}`);
        continue;
      }
      const info = await lstat(filename).catch(() => undefined);
      if (!info?.isFile()) continue;
      if (resources.length === RESOURCE_COUNT) {
        warnings.push(`Skill resource listing truncated after ${RESOURCE_COUNT} files`);
        return resources;
      }
      resources.push(relative(directory, candidate).split("\\").join("/"));
    }
    if (scanned >= SCAN_ENTRIES) {
      warnings.push(`Skill resource discovery stopped at the ${SCAN_ENTRIES}-entry scan budget`);
      break;
    }
  }
  return resources;
}

type ProfileContents = {
  order: number;
  rules: Map<string, ProfileRule>;
  catalog: Map<string, SkillSummary>;
  catalogDigest: string;
  warnings: string[];
};

/** Own session-level personal rules and personal skill discovery on the MCP host. */
export class PersonalProfile {
  private inspectionOrder = 0;
  private latest?: ProfileContents;
  private displayed?: ProfileContents;

  constructor(private readonly config: Config) {}

  /** A slow inspection cannot replace a newer observation or mark anything as displayed. */
  async refresh(signal?: AbortSignal): Promise<void> {
    if (!this.config.profile.enabled) return;
    checkAbort(signal);
    const order = ++this.inspectionOrder;

    const limit = Math.min(this.config.maxFileBytes, RULE_BYTES);
    const rules: ProfileRule[] = [];
    const seenRules = new Set<string>();
    let usedBytes = 0;

    for (const configured of this.config.profile.rules) {
      checkAbort(signal);
      const candidate = expandHome(configured);
      const exists = await lstat(candidate).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw new ToolError("PROFILE_UNAVAILABLE", `Cannot read personal instructions ${candidate}: ${error.message}`);
      });
      if (!exists) continue;
      let filename: string;
      let data: Buffer;
      try {
        const directory = await realpath(dirname(candidate));
        filename = await realpath(candidate);
        if (!within(directory, filename)) throw new Error("Personal instructions resolve outside their configured directory");
        if (seenRules.has(filename)) continue;
        seenRules.add(filename);
        data = await readBoundedUtf8(filename, limit);
      } catch (error) {
        throw new ToolError("PROFILE_UNAVAILABLE",
          `Cannot load personal instructions ${candidate}: ${error instanceof Error ? error.message : String(error)}`);
      }
      usedBytes += data.length;
      if (usedBytes > CONTEXT_BYTES) {
        throw new ToolError("PROFILE_UNAVAILABLE", "Personal instructions exceed the 128 KiB context budget");
      }
      const content = data.toString("utf8").replace(/\r\n/g, "\n");
      if (!content.trim()) continue;
      rules.push({ path: filename, sha256: digest(content), content });
    }

    const warnings: string[] = [];
    const skillFiles: { path: string; scope: string; content: string }[] = [];
    const seenDirs = new Set<string>();
    const seenSkills = new Set<string>();
    let scanned = 0;
    let remaining = CONTEXT_BYTES - usedBytes;

    for (const configured of this.config.profile.skills) {
      checkAbort(signal);
      const candidate = expandHome(configured);
      const directory = await realpath(candidate).catch(() => undefined);
      if (!directory || seenDirs.has(directory)) continue;
      seenDirs.add(directory);
      const entries = boundedEntries(directory, warnings, SCAN_ENTRIES - scanned);
      for (const name of entries) {
        checkAbort(signal);
        scanned++;
        const skillCandidate = join(directory, name, "SKILL.md");
        const exists = await lstat(skillCandidate).then(() => true, () => false);
        if (!exists) continue;
        const filename = await realpath(skillCandidate).catch(() => undefined);
        if (!filename || !within(directory, filename)) {
          warnings.push(`Skill resolves outside its configured directory and was skipped: ${skillCandidate}`);
          continue;
        }
        if (seenSkills.has(filename)) continue;
        if (skillFiles.length === SKILL_COUNT) {
          warnings.push(`Skill catalog truncated after ${SKILL_COUNT} skills`);
          break;
        }
        let content: string;
        try {
          content = await readSkillFrontmatter(filename, this.config.maxFileBytes);
        } catch (error) {
          warnings.push(`Cannot load skill metadata ${skillCandidate}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        const bytes = Buffer.byteLength(content, "utf8");
        if (bytes > remaining) {
          warnings.push("Skill metadata truncated at the shared 128 KiB context budget");
          break;
        }
        remaining -= bytes;
        seenSkills.add(filename);
        skillFiles.push({ path: filename, scope: directory, content });
      }
      if (scanned >= SCAN_ENTRIES) {
        warnings.push(`Skill discovery stopped at the ${SCAN_ENTRIES}-entry scan budget`);
        break;
      }
    }

    checkAbort(signal);
    if (this.latest && order < this.latest.order) return;
    const rootAnchor = join(homedir(), ".neverssh");
    const skills = skillCatalog(rootAnchor, skillFiles, warnings);
    const catalogDigest = digest(JSON.stringify({
      skills: skills.map((skill) => [skill.callName, skill.description, skill.path]),
      warnings,
    }));
    this.latest = {
      order, rules: new Map(rules.map(rule => [rule.path, rule])),
      catalog: new Map(skills.map(skill => [skill.callName, skill])), catalogDigest, warnings,
    };
  }

  /** Compare and render synchronously at response time. A failed formatter leaves delivery pending. */
  deliver<T>(mode: "pending" | "reread" | "file", render: (snapshot: ProfileSnapshot) => T): T | undefined {
    const current = this.latest;
    if (!current) return;
    const previous = this.displayed;
    const updated = [...current.rules.values()].filter(rule =>
      mode === "reread" || previous?.rules.get(rule.path)?.sha256 !== rule.sha256);
    const removed = [...previous?.rules.keys() ?? []].filter(path => !current.rules.has(path));
    const hasCatalog = current.catalog.size > 0 || current.warnings.length > 0;
    const catalogChanged = previous ? current.catalogDigest !== previous.catalogDigest : hasCatalog;
    const showCatalog = catalogChanged || (mode === "reread" && hasCatalog);
    if (!updated.length && !removed.length && (mode === "file" || !showCatalog)) return;
    const changed = removed.length > 0 || updated.some(rule => previous?.rules.has(rule.path));
    const response = render({ rulesDelta: { updated, removed, changed }, catalogChanged: showCatalog,
      skills: [...current.catalog.values()], warnings: current.warnings });
    this.displayed = current;
    return response;
  }

  /** Read one catalogued personal skill or a contained UTF-8 text resource. */
  async read(selected: string, resource: string, signal?: AbortSignal): Promise<SkillRead> {
    if (!this.config.profile.enabled) {
      throw new ToolError("PROFILE_DISABLED",
        "Personal profile is disabled. Provide a workspace target from workspace_open to read project skills, or enable profile in NeverSSH configuration.");
    }
    checkAbort(signal);
    if (!this.latest) await this.refresh(signal);
    const catalog = (this.displayed ?? this.latest)!.catalog;
    const skill = selectCatalogSkill(catalog, selected, 'host(action="list", reread_profile=true)');
    if (isAbsolute(resource) || resource.split(/[\\/]/).includes("..")) {
      throw new ToolError("INVALID_RESOURCE", "Skill resource must be a relative path without parent traversal");
    }
    const directory = await realpath(dirname(skill.path)).catch(() => {
      throw new ToolError("SKILL_PATH_CHANGED", 'The skill directory changed. Refresh with host(action="list", reread_profile=true)');
    });
    if (directory !== skill.directory) {
      throw new ToolError("SKILL_PATH_CHANGED", 'The skill directory changed. Refresh with host(action="list", reread_profile=true)');
    }
    const filename = await realpath(join(directory, resource)).catch(() => {
      throw new ToolError("OPERATION_FAILED", `Skill resource not found: ${resource}`);
    });
    if (!within(directory, filename)) {
      throw new ToolError("INVALID_RESOURCE", "Skill resource resolves outside its skill directory");
    }
    const data = await readBoundedUtf8(filename, Math.min(this.config.maxFileBytes, CONTEXT_BYTES));
    checkAbort(signal);
    const warnings: string[] = [];
    const resources = await listSkillResources(directory, warnings);
    checkAbort(signal);
    if ((this.displayed ?? this.latest)!.catalog.get(selected)?.path !== skill.path) {
      throw new ToolError("SKILL_CATALOG_CHANGED", "The personal skill catalog changed during this read. Retry with a current skill name.");
    }
    return {
      name: selected,
      path: filename,
      directory,
      execution: this.config.local ? "local" : "host",
      content: data.toString("utf8"),
      sha256: digest(data),
      resources,
      warnings,
    };
  }
}
