/** Run the standard worker as the MCP host's current user over private stdio pipes. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import type { SshTarget } from "../config";
import { bounded, checkAbort, ToolError } from "../errors";
import { WORKER_BOOTSTRAP } from "./worker-client";

export const LOCAL_HOST = "local";

export function isLocalHost(host: string, enabled: boolean): boolean {
  return enabled && host === LOCAL_HOST;
}

export function resolveLocalTarget(target: SshTarget) {
  if (target.user !== undefined || target.port !== undefined) {
    throw new ToolError("INVALID_LOCAL_TARGET", "Omit user and port for the local process. It uses the current OS account.");
  }
  const endpoint = { host: hostname(), user: userInfo().username, port: null };
  return { kind: "local" as const, target, endpoint, key: LOCAL_HOST };
}

/** Verify that a local python3 executable runs and satisfies Python 3.8+. */
async function usablePython3(binary: string, signal?: AbortSignal): Promise<boolean> {
  checkAbort(signal);
  const child = spawn(binary, ["-I", "-B", "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 2)"], {
    stdio: "ignore",
  });
  const exit = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", (code) => resolve(code));
  });
  try {
    return (await bounded(exit, 5000, "WORKER_START_FAILED", "Local Python version probe timed out", signal)) === 0;
  } catch (error) {
    if (child.exitCode === null) child.kill("SIGKILL");
    if (signal?.aborted) throw error;
    return false;
  }
}

/** Locate an executable on PATH using standard Node/Bun filesystem APIs. */
export function which(name: string, path = process.env.PATH ?? ""): string | undefined {
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* Continue searching PATH. */ }
  }
  return undefined;
}

/** Prefer local python3 (>= 3.8); fall back to offline uv when system python3 is missing or too old. */
export async function startLocalWorker(signal?: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
  const python3 = which("python3");
  if (python3 && await usablePython3(python3, signal)) {
    return spawn(python3, ["-I", "-B", "-u", "-c", WORKER_BOOTSTRAP], {
      cwd: homedir(), stdio: ["pipe", "pipe", "pipe"],
    });
  }
  const uv = which("uv") ?? join(homedir(), ".local/bin/uv");
  if (!existsSync(uv)) {
    throw new ToolError("RUNTIME_UNSUPPORTED", "Local host requires Python 3.8+ (python3 or uv)");
  }
  return spawn(uv, [
    "run", "--no-project", "--no-config", "--offline", "--no-python-downloads", "--python", ">=3.8",
    "python", "-I", "-B", "-u", "-c", WORKER_BOOTSTRAP,
  ], { cwd: homedir(), stdio: ["pipe", "pipe", "pipe"] });
}
