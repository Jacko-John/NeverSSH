/** Own asynchronous SFTP work independently of the MCP calls that start or query it. */
import { EventEmitter } from "node:events";
import { abortError, bounded, checkAbort, errorText, ToolError } from "../errors";
import type { ShortIds } from "../ids";
import type { SshTransport, RemoteResult } from "../ssh/transport";
import { RemoteOperationError } from "../ssh/request-channel";
import { waitForTask } from "../tasks/wait";
import type { FileRevisions } from "./revisions";
import { download, upload, TransferCleanupError, type TransferOptions, type TransferPhase, type TransferProgress } from "./transfers";

const MAX_ACTIVE_PER_CONNECTION = 2;
const MAX_ACTIVE_TRANSFERS = 8;
const MAX_RETAINED_TRANSFERS = 256;
const RETENTION_MS = 14 * 24 * 60 * 60_000;
const STOP_WAIT_MS = 4000;
// Allow SFTP termination and its independent ten-second remote cleanup request.
const CLOSE_WAIT_MS = 15000;
const SAMPLE_INTERVAL_MS = 1000;

type Direction = "upload" | "download";
type Outcome =
  | { status: "completed"; result: RemoteResult }
  | { status: "failed" | "cancelled" | "unknown"; error: string };

export type TransferRequest = {
  type: Direction;
  connectionId: string;
  workspaceId?: string | undefined;
  args: TransferOptions;
  cwd?: string | undefined;
  revisionPath?: string | undefined;
};

export type TransferTaskResult = {
  task_id: string;
  connection_id: string;
  type: Direction;
  localPath: string;
  remotePath: string;
  status: TransferPhase | "stopping" | Outcome["status"];
  finished: boolean;
  finished_at?: number | undefined;
  bytes?: number | undefined;
  totalBytes?: number | undefined;
  approximate: boolean;
  result?: RemoteResult | undefined;
  error?: string | undefined;
};

type TransferTask = {
  id: string;
  connectionId: string;
  workspaceId?: string | undefined;
  type: Direction;
  localPath: string;
  remotePath: string;
  controller: AbortController;
  signal: AbortSignal;
  changed: EventEmitter;
  progress: TransferProgress;
  lastSampleAt?: number;
  pendingSample?: Promise<void>;
  outcome?: Outcome;
  finishedAt?: number;
  read: boolean;
};

/** An interrupted remote commit cannot be reported as a confirmed failure or cancellation. */
function failedOutcome(task: TransferTask, error: unknown): Outcome {
  const original = error instanceof TransferCleanupError ? error.original : error;
  const code = original instanceof ToolError ? original.code : undefined;
  let status: "failed" | "cancelled" | "unknown" = "failed";
  if (task.progress.phase === "verifying_and_committing" && !(original instanceof RemoteOperationError)) {
    status = "unknown";
  } else if (task.progress.phase === "committing" && !task.progress.commitRejected) {
    status = "unknown";
  } else if (task.signal.aborted && abortError(task.signal).code === "OPERATION_CANCELLED" &&
      (code === "OPERATION_CANCELLED" || code === "OPERATION_INTERRUPTED")) {
    status = "cancelled";
  }
  return { status, error: errorText(error) };
}

export class TransferTaskManager {
  private readonly tasks = new Map<string, TransferTask>();
  private closed = false;

  constructor(private readonly ssh: SshTransport, private readonly files: FileRevisions, private readonly ids: ShortIds) {}

  has(id: string): boolean { return this.tasks.has(id); }

  private get(id: string): TransferTask {
    const task = this.tasks.get(id);
    if (!task) throw new ToolError("TASK_NOT_FOUND", "Task does not exist in this MCP instance");
    return task;
  }

  private prune(): void {
    const expiredBefore = Date.now() - RETENTION_MS;
    for (const task of this.tasks.values()) {
      if (task.finishedAt !== undefined &&
          (task.finishedAt <= expiredBefore || this.tasks.size >= MAX_RETAINED_TRANSFERS)) this.tasks.delete(task.id);
    }
  }

  /** Admit immediately or reject; there is no unbounded queue of deferred file mutations. */
  private start(request: TransferRequest, signal?: AbortSignal): TransferTask {
    checkAbort(signal);
    if (this.closed) {
      throw new ToolError("CONNECTION_LOST", "Transfer admission is closed for this connection");
    }
    const connectionSignal = this.ssh.connectionSignal(request.connectionId);
    let active = 0;
    let onConnection = 0;
    for (const task of this.tasks.values()) {
      if (task.finishedAt !== undefined) continue;
      active++;
      if (task.connectionId === request.connectionId) onConnection++;
    }
    if (onConnection >= MAX_ACTIVE_PER_CONNECTION || active >= MAX_ACTIVE_TRANSFERS) {
      throw new ToolError("TASK_LIMIT_REACHED", "Too many active transfers; wait for or stop one first");
    }
    this.prune();
    if (this.tasks.size >= MAX_RETAINED_TRANSFERS) throw new ToolError("TASK_LIMIT_REACHED", "Transfer registry is full");

    const controller = new AbortController();
    const task: TransferTask = {
      id: `task_${this.ids.next()}`, connectionId: request.connectionId, workspaceId: request.workspaceId, type: request.type,
      localPath: request.args.localPath, remotePath: request.args.remotePath,
      controller, signal: AbortSignal.any([controller.signal, connectionSignal]),
      changed: new EventEmitter(), progress: { phase: "preparing" }, read: false,
    };
    this.tasks.set(task.id, task);
    void this.run(task, request);
    return task;
  }

  /** Publish the revision when a background upload completes, not when somebody queries its result. */
  private async run(task: TransferTask, request: TransferRequest): Promise<void> {
    try {
      const transfer = request.type === "upload" ? upload : download;
      const result = await transfer(this.ssh, task.connectionId, request.args, request.cwd, task.signal,
        progress => { task.progress = progress; });
      if (request.type === "upload") {
        this.files.remember(task.connectionId, request.revisionPath ?? request.args.remotePath, result);
      }
      task.outcome = { status: "completed", result };
    } catch (error) {
      if (error instanceof TransferCleanupError) this.ssh.markTransferCleanupUnconfirmed(task.connectionId);
      task.outcome = failedOutcome(task, error);
    } finally {
      // Never retain progress closures that capture SSH or temporary files in completed records.
      task.progress = { phase: task.progress.phase };
      task.finishedAt = Date.now();
      task.changed.emit("change");
    }
  }

  private snapshot(task: TransferTask): TransferTaskResult {
    const { outcome, progress } = task;
    return {
      task_id: task.id, connection_id: task.connectionId, type: task.type,
      localPath: task.localPath, remotePath: task.remotePath,
      status: outcome?.status ?? (task.signal.aborted ? "stopping" : progress.phase),
      finished: outcome !== undefined,
      finished_at: task.finishedAt,
      bytes: progress.bytes, totalBytes: progress.totalBytes, approximate: progress.sampleBytes !== undefined,
      ...(outcome?.status === "completed" ? { result: outcome.result } : outcome ? { error: outcome.error } : {}),
    };
  }

  private wait(task: TransferTask, waitMs: number | null, signal?: AbortSignal): Promise<void> {
    return waitForTask(task.changed, () => task.finishedAt !== undefined, waitMs, signal);
  }

  /** The initial wait can hand off a live handle; a cancelled initial call requests a stop. */
  async execute(request: TransferRequest, waitMs: number, signal?: AbortSignal): Promise<TransferTaskResult> {
    const task = this.start(request, signal);
    try {
      await this.wait(task, waitMs, signal);
      checkAbort(signal);
    } catch {
      await this.stop(task.id);
      throw new ToolError("OPERATION_CANCELLED", `Transfer call cancelled; stop requested for ${task.id}. Query its final status before retrying.`);
    }
    return this.snapshot(task);
  }

  /** Observe just the current staging file; concurrent queries share one bounded, best-effort sample. */
  private async refresh(task: TransferTask, signal?: AbortSignal): Promise<void> {
    const progress = task.progress;
    if (!progress.sampleBytes || task.outcome || task.signal.aborted) return;
    if (!task.pendingSample && (task.lastSampleAt === undefined || Date.now() - task.lastSampleAt >= SAMPLE_INTERVAL_MS)) {
      task.lastSampleAt = Date.now();
      const sampleSignal = AbortSignal.any([task.signal, AbortSignal.timeout(SAMPLE_INTERVAL_MS)]);
      task.pendingSample = progress.sampleBytes(sampleSignal).then(bytes => {
        if (task.progress === progress && bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 0) {
          progress.bytes = bytes;
        }
      }).catch(() => { /* A missing or unavailable staging file does not fail its transfer. */ })
        .finally(() => { delete task.pendingSample; });
    }
    if (task.pendingSample) {
      try { await bounded(task.pendingSample, SAMPLE_INTERVAL_MS, "TASK_PREVIEW_TIMEOUT", "Transfer progress sample timed out", signal); }
      catch { checkAbort(signal); }
    }
  }

  /** Only terminal results are marked read; active transfers always remain discoverable. */
  markRead(result: TransferTaskResult): void {
    const task = this.tasks.get(result.task_id);
    if (task && result.finished) task.read = true;
  }

  async output(id: string, waitMs: number | null, signal?: AbortSignal): Promise<TransferTaskResult> {
    const task = this.get(id);
    await this.wait(task, waitMs, signal);
    await this.refresh(task, signal);
    checkAbort(signal);
    const result = this.snapshot(task);
    this.markRead(result);
    return result;
  }

  list(connectionId?: string, workspaceId?: string): TransferTaskResult[] {
    this.prune();
    return [...this.tasks.values()]
      .filter(task => (task.finishedAt === undefined || !task.read) &&
        (connectionId === undefined || task.connectionId === connectionId) &&
        (workspaceId === undefined || task.workspaceId === workspaceId))
      .sort((left, right) => Number(left.finishedAt !== undefined) - Number(right.finishedAt !== undefined) ||
        (right.finishedAt ?? 0) - (left.finishedAt ?? 0))
      .map(task => this.snapshot(task));
  }

  private requestStop(task: TransferTask): void {
    if (!task.outcome) task.controller.abort(new ToolError("OPERATION_CANCELLED", "Transfer cancelled"));
  }

  async stop(id: string): Promise<TransferTaskResult> {
    const task = this.get(id);
    this.requestStop(task);
    await this.wait(task, STOP_WAIT_MS);
    return this.snapshot(task);
  }

  private async stopMatching(connectionId?: string): Promise<boolean> {
    const active = [...this.tasks.values()].filter(task => !task.outcome &&
      (connectionId === undefined || task.connectionId === connectionId));
    for (const task of active) this.requestStop(task);
    await Promise.all(active.map(task => this.wait(task, CLOSE_WAIT_MS)));
    return active.every(task => task.finishedAt !== undefined);
  }

  /** The runtime has already retired admission, leaving SSH available for cleanup. */
  stopConnection(id: string): Promise<boolean> {
    return this.stopMatching(id);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopMatching();
  }
}
