/** The shipped provider uses exactly the same process protocol as external adapters. */
import { closeSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_DISCOVERY_ADAPTERS, MAX_HOST_ALIASES, type Config, type ProcessTarget } from "./config";
import { which } from "./ssh/local";

declare const NEVERSSH_INSPIRE_ARCHIVE: string;

function application(): string {
  if (typeof NEVERSSH_INSPIRE_ARCHIVE === "undefined") {
    return fileURLToPath(new URL("../adapters/inspire/src/", import.meta.url));
  }
  const directory = mkdtempSync(join(tmpdir(), "neverssh-inspire-"));
  process.once("exit", () => rmSync(directory, { force: true, recursive: true }));
  const path = join(directory, "inspire.pyz");
  writeFileSync(path, NEVERSSH_INSPIRE_ARCHIVE, { encoding: "base64", mode: 0o600, flag: "wx" });
  return path;
}

/** Resolve the CLI symlink, never the interpreter symlink (it identifies the venv).
 * Read a bounded shebang, without running arbitrary shell wrapper contents. */
export function inspirePython(override?: string): string | undefined {
  if (override) {
    const path = override.startsWith("~/") ? join(homedir(), override.slice(2)) : override;
    if (!isAbsolute(path)) throw new Error("--inspire-python requires an absolute interpreter path");
    return path;
  }
  try {
    const executable = which("inspire") ?? which("inspire", join(homedir(), ".local/bin"));
    if (!executable) return undefined;
    const cli = realpathSync(executable);
    const fd = openSync(cli, "r");
    const buffer = Buffer.alloc(4096);
    let bytes: number;
    try { bytes = readSync(fd, buffer); }
    finally { closeSync(fd); }
    const first = buffer.toString("utf8", 0, bytes).split(/\r?\n/, 1)[0]!;
    const interpreter = /^#!\s*(\/[^\s]+\/python(?:\d+(?:\.\d+)?)?)\s*$/.exec(first);
    if (interpreter) return interpreter[1];
    const env = /^#!\s*\/usr\/bin\/env\s+(python(?:\d+(?:\.\d+)?)?)\s*$/.exec(first);
    if (env) return which(env[1]!);
    // pip may use a shell trampoline when the venv path contains spaces.
    return which("python", dirname(cli)) ?? which("python3", dirname(cli));
  } catch {
    return undefined;
  }
}

export function enableInspire(config: Config, account: string, python?: string, workspace?: string): void {
  if (Object.hasOwn(config.targets, "inspire")) {
    throw new Error("--inspire conflicts with targets.inspire. Remove the old entry or use a different alias.");
  }
  const specs = Object.values(config.targets);
  if (specs.length >= MAX_HOST_ALIASES || specs.filter(spec => spec.discover).length >= MAX_DISCOVERY_ADAPTERS) {
    throw new Error("Too many configured targets to enable --inspire");
  }
  const command = inspirePython(python);
  // Keep the namespace even when the CLI is missing. Discovery can then report
  // the unavailable provider alongside healthy SSH and other process targets.
  const target: ProcessTarget = {
    type: "process", builtin: "inspire", discover: true, command: command ?? "",
    // Ignore PYTHONPATH, but keep user site packages for a pip --user CLI.
    args: command ? ["-E", "-B", "-u", application(), "--account", account] : [],
  };
  if (workspace) target.args.push("--workspace", workspace);
  config.targets.inspire = target;
}
