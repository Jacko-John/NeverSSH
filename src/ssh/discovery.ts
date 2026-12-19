/** Combine literal SSH aliases, configured adapters and optional local access. */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { MAX_HOST_ALIASES, PROCESS_PREFIX, sshHostField, targetAllowed, type Config, type ProcessTarget } from "../config";
import { checkAbort, ToolError } from "../errors";
import { AdapterDiscovery } from "./adapter-discovery";
import { resolveTarget } from "./targets";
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
        for (const host of values) if (!/[!*?]/.test(host) && sshHostField.safeParse(host).success) hosts.add(host);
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

export type DiscoveredHost = { host: string; label?: string };
type Inventory = { servers: DiscoveredHost[]; warnings?: string[] };

export class Discovery {
  constructor(private readonly config: Config, private readonly adapters = new AdapterDiscovery()) {}

  /** Return all enumerable candidates allowed by the same endpoint policy as direct connections. */
  async discover(signal?: AbortSignal): Promise<Inventory> {
    checkAbort(signal);
    const ssh = await configuredHosts(this.config);
    if (this.config.local && !ssh.includes(LOCAL_HOST)) ssh.push(LOCAL_HOST);
    const hosts: DiscoveredHost[] = ssh.map(host => ({ host }));
    const providers: [string, ProcessTarget][] = [];
    for (const [alias, spec] of Object.entries(this.config.targets)) {
      if (spec.discover) providers.push([alias, spec]);
      else hosts.push({ host: PROCESS_PREFIX + alias });
    }

    const warnings = await this.appendAdapters(providers, hosts, signal);
    let servers = hosts;
    if (this.config.allow === undefined && !this.config.deny.length) {
      hosts.sort((a, b) => {
        if (a.host === b.host) return 0;
        return a.host < b.host ? -1 : 1;
      });
    } else {
      servers = await this.allowed(hosts, signal);
    }
    return warnings.length ? { servers, warnings } : { servers };
  }

  private async appendAdapters(providers: [string, ProcessTarget][], hosts: DiscoveredHost[], signal?: AbortSignal) {
    const warnings: string[] = [];
    // One broken provider must not hide SSH or other adapters. Keep diagnostics
    // in configuration order regardless of which concurrent scan finished first.
    const scans = await Promise.allSettled(providers.map(([alias, spec]) => this.adapters.list(alias, spec, signal)));
    checkAbort(signal);
    let remaining = MAX_HOST_ALIASES;
    for (const [index, scan] of scans.entries()) {
      const prefix = providers[index]![0];
      if (scan.status === "rejected") {
        const error = scan.reason;
        if (!(error instanceof ToolError) || error.code === "OPERATION_CANCELLED") throw error;
        warnings.push(`${prefix}: ${error.message}`);
        continue;
      }
      if (scan.value.hosts.length > remaining) {
        warnings.push(`${prefix}: Too many discovered hosts. Narrow adapter scope.`);
        continue;
      }
      remaining -= scan.value.hosts.length;
      if (scan.value.incomplete) warnings.push(`${prefix}: Partial inventory. Check adapter access.`);
      for (const { name, label } of scan.value.hosts) {
        hosts.push({ host: `${prefix}/${name}`, ...(label ? { label } : {}) });
      }
    }

    return warnings;
  }

  private async allowed(hosts: DiscoveredHost[], signal?: AbortSignal): Promise<DiscoveredHost[]> {
    // Evaluate restricted targets with bounded concurrency, then restore stable ordering.
    const servers: DiscoveredHost[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, hosts.length) }, async () => {
      while (next < hosts.length) {
        const entry = hosts[next++]!;
        const { endpoint } = await resolveTarget(this.config, { host: entry.host }, signal);
        if (targetAllowed(this.config, entry, endpoint)) servers.push(entry);
      }
    }));
    return servers.sort((a, b) => a.host.localeCompare(b.host));
  }
}
