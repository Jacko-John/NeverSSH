/** A caller's wait is independent of the lifetime of an asynchronous task. */
import type { EventEmitter } from "node:events";
import { checkAbort, ToolError } from "../errors";

export async function waitForTask(changed: EventEmitter, finished: () => boolean,
  waitMs: number | null, signal?: AbortSignal): Promise<void> {
  checkAbort(signal);
  if (finished() || (waitMs !== null && waitMs <= 0)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      changed.removeListener("change", onChange);
      signal?.removeEventListener("abort", abort);
    };
    const done = () => { cleanup(); resolve(); };
    const onChange = () => { if (finished()) done(); };
    const abort = () => { cleanup(); reject(new ToolError("OPERATION_CANCELLED", "Waiting cancelled")); };
    const timer = waitMs === null ? undefined : setTimeout(done, waitMs);
    changed.on("change", onChange);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
