/** Enumerates literal SSH aliases; an inventory entry is a candidate, never proof of reachability. */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { hostField, MAX_HOST_ALIASES, targetAllowed, type Config } from "../config";
import { ToolError } from "../errors";
import { resolveTarget } from "./openssh";
import { LOCAL_HOST } from "./local";

/** Tokenize configuration words with quoted values, comments, escapes, and keyword=value syntax. */
function words(line: string): string[] {
  const result: string[] = [];
  let word = "";
  let quote = "";
  let escaped = false;
  for (const character of line) {
    if (escaped) { word += character; escaped = false; continue; }
    if (character === "\\") { escaped = true; continue; }
    if (quote) { if (character === quote) quote = ""; else word += character; continue; }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (character === "#") break;
    if (/\s/.test(character) || (character === "=" && result.length === 0)) {
      if (word) { result.push(word); word = ""; }
    } else word += character;
  }
  if (word) result.push(word);
  return result;
}

const MAX_INCLUDE_DEPTH = 16;
const MAX_INCLUDE_FILES = 512;

/** Convert one POSIX path-segment glob pattern into a filename matcher without shell expansion. */
function globSegmentMatcher(segment: string): (name: string) => boolean {
  let source = "^";
  for (let index = 0; index < segment.length; index++) {
    const ch = segment[index]!;
    if (ch === "\\" && index + 1 < segment.length) {
      source += segment[++index]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (ch === "*") {
      source += ".*";
    } else if (ch === "?") {
      source += ".";
    } else if (ch === "[") {
      let close = index + 1;
      if (close < segment.length && (segment[close] === "!" || segment[close] === "^")) close++;
      if (close < segment.length && segment[close] === "]") close++;
      while (close < segment.length && segment[close] !== "]") close++;
      if (close < segment.length) {
        let body = segment.slice(index + 1, close);
        if (body.startsWith("!")) body = "^" + body.slice(1);
        source += `[${body}]`;
        index = close;
      } else {
        source += "\\[";
      }
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  try {
    const expression = new RegExp(`${source}$`);
    return (name) => expression.test(name);
  } catch {
    return (name) => name === segment;
  }
}

/** Expand an absolute SSH Include glob to existing regular files using standard Node/Bun fs APIs. */
async function expandIncludeGlob(pattern: string): Promise<string[]> {
  const segments = resolve(pattern).split("/").filter(Boolean);
  if (!segments.length) return [];
  const matches = new Set<string>();
  const seenDirs = new Set<string>();

  const walk = async (current: string, index: number, depth: number): Promise<void> => {
    if (matches.size > MAX_INCLUDE_FILES || depth > MAX_INCLUDE_DEPTH) return;
    if (index === segments.length) {
      const info = await stat(current).catch(() => undefined);
      if (info?.isFile()) matches.add(current);
      return;
    }
    const segment = segments[index]!;
    if (segment === "**") {
      await walk(current, index + 1, depth);
      const canonical = await realpath(current).catch(() => undefined);
      const key = `${index}:${canonical}`;
      if (!canonical || seenDirs.has(key)) return;
      seenDirs.add(key);
      const entries = await readdir(current).catch(() => []);
      for (const name of entries.sort()) {
        if (matches.size > MAX_INCLUDE_FILES) return;
        const next = join(current, name);
        const info = await stat(next).catch(() => undefined);
        if (info?.isDirectory()) await walk(next, index, depth + 1);
      }
      return;
    }
    if (!/[*?[\]\\]/.test(segment)) {
      await walk(join(current, segment), index + 1, depth);
      return;
    }
    const match = globSegmentMatcher(segment);
    const entries = await readdir(current).catch(() => []);
    for (const name of entries.sort()) {
      if (matches.size > MAX_INCLUDE_FILES) return;
      if (match(name)) await walk(join(current, name), index + 1, depth + 1);
    }
  };

  await walk("/", 0, 0);
  return [...matches].sort();
}

/** Read static Include trees without evaluating Match exec, scanning networks, or reading keys. */
export async function configuredHosts(config: Config): Promise<string[]> {
  const hosts = new Set<string>();
  const visited = new Set<string>();
  let bytes = 0;
  const visit = async (filename: string, base: string, optional: boolean, depth: number): Promise<void> => {
    if (depth > MAX_INCLUDE_DEPTH || visited.size >= MAX_INCLUDE_FILES) throw new ToolError("DISCOVERY_FAILED", "SSH Include tree exceeds discovery limits");
    const canonical = await realpath(filename).catch((error: NodeJS.ErrnoException) => {
      if (optional && error.code === "ENOENT") return undefined;
      throw new ToolError("DISCOVERY_FAILED", `Cannot read SSH configuration: ${filename}`);
    });
    if (!canonical || visited.has(canonical)) return;
    visited.add(canonical);
    const info = await stat(canonical);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new ToolError("DISCOVERY_FAILED", "SSH configuration must be a bounded regular file");
    const content = await readFile(canonical, "utf8").catch(() => { throw new ToolError("DISCOVERY_FAILED", `Cannot read SSH configuration: ${filename}`); });
    bytes += Buffer.byteLength(content);
    if (bytes > 2 * 1024 * 1024) throw new ToolError("DISCOVERY_FAILED", "SSH configuration exceeds the discovery size limit");
    for (const line of content.split(/\r?\n/)) {
      const [keyword, ...values] = words(line);
      if (keyword?.toLowerCase() === "host") {
        for (const host of values) if (!/[!*?]/.test(host) && hostField.safeParse(host).success) hosts.add(host);
        if (hosts.size > MAX_HOST_ALIASES) throw new ToolError("DISCOVERY_FAILED", `More than ${MAX_HOST_ALIASES} literal SSH aliases; narrow the SSH configuration`);
      } else if (keyword?.toLowerCase() === "include") {
        for (let pattern of values) {
          // Per-target tokens cannot be expanded without an actual destination. Direct connect still works.
          if (pattern.includes("%") || pattern.includes("${")) continue;
          if (pattern.startsWith("~/")) pattern = join(homedir(), pattern.slice(2));
          else if (!isAbsolute(pattern)) pattern = join(base, pattern);
          const included = await expandIncludeGlob(pattern);
          for (const path of included) await visit(path, base, false, depth + 1);
        }
      }
    }
  };
  if (config.sshConfig) await visit(config.sshConfig, join(homedir(), ".ssh"), false, 0);
  else {
    await visit(join(homedir(), ".ssh/config"), join(homedir(), ".ssh"), true, 0);
    await visit("/etc/ssh/ssh_config", "/etc/ssh", true, 0);
  }
  return [...hosts].sort();
}

export class Discovery {
  constructor(private readonly config: Config) {}

  /** Return all enumerable candidates allowed by the same endpoint policy as direct connections. */
  async discover(signal?: AbortSignal): Promise<{ servers: { host: string }[] }> {
    const enableLocal = this.config.local;
    const hosts = await configuredHosts(this.config);
    if (enableLocal && !hosts.includes(LOCAL_HOST)) {
      hosts.push(LOCAL_HOST);
      hosts.sort();
    }
    // Unrestricted discovery only reads configuration; it does not resolve or connect to hosts.
    if (this.config.allow === undefined && !this.config.deny.length) {
      return { servers: hosts.map((host) => ({ host })) };
    }

    // Evaluate restricted targets with bounded concurrency, then restore stable ordering.
    const servers: { host: string }[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, hosts.length) }, async () => {
      while (next < hosts.length) {
        const target = { host: hosts[next++]! };
        const { endpoint } = await resolveTarget(this.config, target, signal, enableLocal);
        if (targetAllowed(this.config, target, endpoint)) servers.push(target);
      }
    }));
    servers.sort((a, b) => a.host.localeCompare(b.host));
    return { servers };
  }
}
