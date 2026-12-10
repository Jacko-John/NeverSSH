/** Run the standard worker as the MCP host's current user over private stdio pipes. */
import { spawn } from "node:child_process";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import type { SshTarget } from "../config";
import { ToolError } from "../errors";
import { WORKER_BOOTSTRAP } from "./worker-client";

export const LOCAL_HOST = "local";

export function resolveLocalTarget(target: SshTarget) {
  if (target.user !== undefined || target.port !== undefined) {
    throw new ToolError("INVALID_LOCAL_TARGET", "Omit user and port for the local process. It uses the current OS account.");
  }
  const endpoint = { host: hostname(), user: userInfo().username, port: null };
  return { kind: "local" as const, target, endpoint, key: LOCAL_HOST };
}

export function startLocalWorker() {
  const uv = Bun.which("uv") ?? join(homedir(), ".local/bin/uv");
  return spawn(uv, [
    "run", "--no-project", "--no-config", "--offline", "--no-python-downloads", "--python", ">=3.8",
    "python", "-I", "-B", "-u", "-c", WORKER_BOOTSTRAP,
  ], { cwd: homedir(), stdio: ["pipe", "pipe", "pipe"] });
}
