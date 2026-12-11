/** Validate transfer endpoints and commit staged payloads for SSH and local connections. */
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, realpath, rename, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Config } from "../config";
import { type RemoteResult, SshTransport } from "../ssh/transport";
import { bounded, checkAbort, ToolError } from "../errors";
import { hashPayload, payloadSize, READ_PAYLOAD, withStagingFile } from "./staging";

/** Keep one wording for every transfer-root rejection. */
function outsideTransferRoot(): Error {
  return new Error("Local path is outside localTransferRoots; use a path inside a configured transfer directory");
}

/** Check a resolved path is inside one configured transfer root. */
function inside(root: string, path: string): boolean {
  const tail = relative(root, path);
  return tail === "" || (tail !== ".." && !tail.startsWith("../") && !isAbsolute(tail));
}

/** Create local parents after checking existing ancestors against any configured boundary. */
async function ensureParent(config: Config, parent: string): Promise<void> {
  if (config.localTransferRoots.length) {
    let existing = parent;
    while (!(await stat(existing).then((info) => info.isDirectory()).catch(() => false))) {
      const next = dirname(existing);
      if (next === existing) throw outsideTransferRoot();
      existing = next;
    }
    // Configured roots are canonical; a spelling such as /tmp may itself be a symlink.
    const canonical = await realpath(existing);
    if (!config.localTransferRoots.some(root => inside(root, canonical))) throw outsideTransferRoot();
  }
  await mkdir(parent, { recursive: true });
}

/** Resolve absolute local paths, enforcing a transfer-root boundary only when configured. */
export async function transferPath(config: Config, filename: string, writing: boolean): Promise<string> {
  if (!isAbsolute(filename)) throw new Error("local_path must be absolute");
  const normalized = resolve(filename);
  let canonical: string;
  if (writing) {
    const info = await lstat(normalized).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info && !info.isFile()) throw new Error("Download destination must be a regular file, never a symlink");
    await ensureParent(config, dirname(normalized));
    canonical = join(await realpath(dirname(normalized)), basename(normalized));
  } else {
    canonical = await realpath(normalized);
  }
  if (config.localTransferRoots.length && !config.localTransferRoots.some((root) => inside(root, canonical))) {
    throw outsideTransferRoot();
  }
  return canonical;
}

/** Expand tilde against HOME, while ordinary relative paths resolve against the requested base. */
function resolveFrom(value: string, base: string, home: string): string {
  const expanded = value === "~" ? home : value.startsWith("~/") ? posix.join(home, value.slice(2)) : value;
  return expanded.startsWith("/") ? posix.normalize(expanded) : posix.normalize(posix.join(base, expanded));
}

/** File revisions and transfers must resolve the same request to the same path. */
export function remotePath(path: string, home: string, cwd?: string): string {
  return resolveFrom(path, cwd ? resolveFrom(cwd, home, home) : home, home);
}

type TransferTarget = { path: string; exists: boolean; size?: number; sha256?: string };

export type TransferOptions = {
  localPath: string;
  remotePath: string;
  overwrite: boolean;
  expectedSha256?: string | undefined;
  expectedRemotePath?: string | undefined;
};

/** A stage reports its own bytes; the network stage can sample the temporary file on demand. */
export type TransferPhase = "preparing" | "transferring" | "verifying" | "verifying_and_committing" | "committing";
export type TransferProgress = {
  phase: TransferPhase;
  bytes?: number | undefined;
  totalBytes?: number | undefined;
  sampleBytes?: ((signal: AbortSignal) => Promise<number | undefined>) | undefined;
  commitRejected?: boolean | undefined;
};
type TransferObserver = (progress: TransferProgress) => void;

/** Preserve the original operation failure while exposing an uncertain remote cleanup. */
export class TransferCleanupError extends ToolError {
  constructor(readonly original: unknown) {
    super(original instanceof ToolError ? original.code : "OPERATION_FAILED",
      (original instanceof Error ? original.message : String(original)) +
      "\nRemote upload staging cleanup could not be confirmed; inspect the remote directory.");
  }
}

function hashingProgress(phase: TransferPhase, observe?: TransferObserver) {
  if (!observe) return undefined;
  return (bytes: number, estimatedTotal: number) => observe({
    phase, bytes, totalBytes: bytes <= estimatedTotal ? estimatedTotal : undefined,
  });
}

/** Stream a local file directly into staging while hashing in one pass under the transfer timeout. */
async function stageLocalPayload(
  ssh: SshTransport,
  connectionId: string,
  source: FileHandle,
  destination: string,
  signal: AbortSignal | undefined,
  observe?: TransferObserver,
): Promise<{ size: number; sha256: string }> {
  const timeoutMs = ssh.config.transferTimeoutSeconds * 1000;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new ToolError("TRANSFER_TIMEOUT", "Local transfer exceeded its time limit")), timeoutMs);
  const combined = AbortSignal.any([ssh.connectionSignal(connectionId), deadline.signal, ...(signal ? [signal] : [])]);
  try {
    return await hashPayload(source, ssh.config.maxTransferBytes, combined, destination, hashingProgress("transferring", observe));
  } finally {
    clearTimeout(timer);
  }
}

/** Stage and verify one bounded binary upload on the selected connection. */
export async function upload(ssh: SshTransport, connectionId: string, args: TransferOptions, cwd?: string,
  signal?: AbortSignal, observe?: TransferObserver): Promise<RemoteResult> {
  checkAbort(signal);
  const requestedSource = await transferPath(ssh.config, args.localPath, false);
  await ssh.prepareSftp(connectionId, signal);
  const filename = await transferPath(ssh.config, requestedSource, false);
  const timeoutMs = ssh.config.transferTimeoutSeconds * 1000;
  const requested = remotePath(args.remotePath, ssh.cwd(connectionId), cwd);

  if (ssh.get(connectionId).link.execution === "local") {
    const source = await open(filename, READ_PAYLOAD);
    let temporary: string | undefined;
    try {
      await payloadSize(source, ssh.config.maxTransferBytes);
      const remote = await uploadTarget(ssh, connectionId, args, requested, signal);
      temporary = posix.join(posix.dirname(remote), `.neverssh-upload-${randomUUID()}`);
      const { sha256 } = await stageLocalPayload(ssh, connectionId, source, temporary, signal, observe);
      checkAbort(signal);
      observe?.({ phase: "verifying_and_committing" });
      const result = await ssh.run(connectionId, "commit_upload", {
        path: remote, expectedPath: remote, temporary, overwrite: args.overwrite, sha256,
        ...(args.expectedSha256 ? { expectedSha256: args.expectedSha256 } : {}),
      }, undefined, signal, timeoutMs);
      return { ...result, localPath: filename };
    } catch (error) {
      if (temporary && !(await removeRemoteStaging(ssh, connectionId, temporary))) throw new TransferCleanupError(error);
      throw error;
    } finally {
      await source.close();
    }
  }

  return withStagingFile(join(tmpdir(), "neverssh-upload-"), async snapshot => {
    const handle = await open(filename, READ_PAYLOAD);
    const { sha256, size } = await hashPayload(handle, ssh.config.maxTransferBytes, signal, snapshot,
      hashingProgress("preparing", observe)).finally(() => handle.close());
    const remote = await uploadTarget(ssh, connectionId, args, requested, signal);
    const temporary = posix.join(posix.dirname(remote), `.neverssh-upload-${randomUUID()}`);
    try {
      observe?.({
        phase: "transferring", totalBytes: size,
        sampleBytes: async (sampleSignal) => {
          const info = await ssh.run(connectionId, "stat", { path: temporary }, undefined, sampleSignal, 1000);
          return info.exists === true && typeof info.size === "number" ? info.size : undefined;
        },
      });
      await ssh.transfer(connectionId, { op: "put", source: snapshot, destination: temporary }, signal, timeoutMs);
      checkAbort(signal);
      // The worker verifies and atomically commits in one request; its intermediate phase is not observed.
      observe?.({ phase: "verifying_and_committing" });
      const result = await ssh.run(connectionId, "commit_upload", {
        path: remote, expectedPath: remote, temporary, overwrite: args.overwrite, sha256,
        ...(args.expectedSha256 ? { expectedSha256: args.expectedSha256 } : {}),
      }, undefined, signal, timeoutMs);
      return { ...result, localPath: filename };
    } catch (error) {
      // Cleanup must still run when the request's own cancellation signal has already fired.
      if (!(await removeRemoteStaging(ssh, connectionId, temporary))) throw new TransferCleanupError(error);
      throw error;
    }
  });
}

/** A commit may already have removed staging; an unsuccessful rm alone does not prove a leak. */
async function removeRemoteStaging(ssh: SshTransport, connectionId: string, temporary: string): Promise<boolean> {
  try {
    await ssh.transfer(connectionId, { op: "rm", path: temporary }, undefined, 10000);
    return true;
  } catch {
    try {
      const signal = AbortSignal.timeout(1000);
      const inspection = ssh.run(connectionId, "stat", { path: temporary }, undefined, signal, 1000, true);
      const result = await bounded(inspection, 1000, "CLEANUP_TIMEOUT", "Staging inspection timed out");
      return result.exists === false;
    } catch { return false; }
  }
}

/** Pin the remote target before staging. The worker checks conflicts again at commit. */
async function uploadTarget(ssh: SshTransport, connectionId: string, args: TransferOptions,
  requested: string, signal?: AbortSignal): Promise<string> {
  const target = await ssh.run(connectionId, "prepare_upload", {
    path: requested, ...(args.expectedRemotePath && { expectedPath: args.expectedRemotePath }),
    ...(args.expectedSha256 && { checkRevision: true }),
  }, undefined, signal, args.expectedSha256 ? ssh.config.transferTimeoutSeconds * 1000 : undefined) as unknown as TransferTarget;
  if (args.expectedSha256) {
    if (!target.exists) throw new Error("Content conflict: expected file does not exist");
    if (target.sha256 !== args.expectedSha256) throw new Error("Content conflict: SHA-256 does not match");
  } else if (target.exists && !args.overwrite) {
    throw new Error("File exists: set overwrite=true or provide expected_sha256");
  }
  return target.path;
}

/** Download into a private local temporary file before committing atomically. */
export async function download(ssh: SshTransport, connectionId: string, args: TransferOptions,
  cwd?: string, signal?: AbortSignal, observe?: TransferObserver): Promise<RemoteResult> {
  checkAbort(signal);
  const filename = await transferPath(ssh.config, args.localPath, true);
  await ssh.prepareSftp(connectionId, signal);
  if (!args.overwrite && await lstat(filename).then(() => true).catch(() => false)) {
    throw new Error("Local destination exists; set overwrite=true explicitly");
  }
  const requested = remotePath(args.remotePath, ssh.cwd(connectionId), cwd);
  // Fix the canonical source and check its size before moving its bytes.
  const info = await ssh.run(connectionId, "stat", {
    path: requested, ...(args.expectedRemotePath && { expectedPath: args.expectedRemotePath }),
  }, undefined, signal) as unknown as TransferTarget;
  if (!info.exists) throw new Error("Remote file does not exist: " + requested);
  if (info.size !== undefined && info.size > ssh.config.maxTransferBytes) throw new Error("Remote file exceeds maxTransferBytes");
  const remote = info.path;
  return withStagingFile(join(dirname(filename), ".neverssh-download-"), async temporary => {
    let payload: { size: number; sha256: string };
    if (ssh.get(connectionId).link.execution === "local") {
      const source = await open(remote, READ_PAYLOAD);
      try {
        payload = await stageLocalPayload(ssh, connectionId, source, temporary, signal, observe);
      } finally { await source.close(); }
    } else {
      observe?.({
        phase: "transferring", totalBytes: info.size,
        sampleBytes: async () => (await stat(temporary)).size,
      });
      await ssh.transfer(connectionId, { op: "get", source: remote, destination: temporary }, signal, ssh.config.transferTimeoutSeconds * 1000);
      observe?.({ phase: "verifying" });
      const handle = await open(temporary, READ_PAYLOAD);
      try {
        payload = await hashPayload(handle, ssh.config.maxTransferBytes, signal, undefined, hashingProgress("verifying", observe));
        await handle.chmod(0o600);
      } finally { await handle.close(); }
    }
    // Revalidate the destination type and any configured root boundary before committing.
    await transferPath(ssh.config, filename, true);
    checkAbort(signal);
    observe?.({ phase: "committing" });
    try {
      if (args.overwrite) await rename(temporary, filename);
      else await link(temporary, filename);
    } catch (error) {
      observe?.({ phase: "committing", commitRejected: true });
      throw error;
    }
    return { path: remote, localPath: filename, ...payload };
  });
}
