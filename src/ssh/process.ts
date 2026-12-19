/** Launch a trusted stdio adapter in its own process group. No shell or MCP-supplied argv. */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { ProcessTarget } from "../config";
import { inspireEnvironment } from "../system-proxy";
import { WORKER_BOOTSTRAP } from "./worker-client";

type AdapterRequest = { mode: "discover" } | { mode: "worker"; target: string | undefined };

export function startAdapter(spec: ProcessTarget, request: AdapterRequest) {
  const env = { ...process.env };
  if (spec.builtin === "inspire") inspireEnvironment(env);
  // Never let an inherited selector change the role of a static adapter.
  delete env.NEVERSSH_DISCOVER;
  delete env.NEVERSSH_TARGET;
  delete env.NEVERSSH_WORKER_BOOTSTRAP;
  if (request.mode === "discover") {
    env.NEVERSSH_DISCOVER = "1";
  } else {
    env.NEVERSSH_WORKER_BOOTSTRAP = WORKER_BOOTSTRAP;
    if (request.target !== undefined) env.NEVERSSH_TARGET = request.target;
  }
  const child = spawn(spec.command, spec.args, {
    cwd: homedir(),
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  // WorkerClient sends TERM to its child. A stuck adapter or an orphan with inherited
  // stdio must not keep the MCP server alive after cancellation or transport loss.
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const killGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, "SIGKILL"); }
    catch { /* The process group is already gone. */ }
  };
  child.once("exit", () => {
    clearTimeout(escalation);
    killGroup();
  });
  const stop = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      escalation ??= setTimeout(killGroup, 3000);
    }
  };
  return { child, stop, killGroup };
}
