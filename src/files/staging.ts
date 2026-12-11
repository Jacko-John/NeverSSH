/** Bounded staging, copying, and verification for file transfers. */
import { createHash, type Hash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { checkAbort } from "../errors";

export const READ_PAYLOAD = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
type Progress = (bytes: number, estimatedTotal: number) => void;

/** Keep the payload private until the caller commits it, and remove it on every exit. */
export async function withStagingFile<T>(prefix: string, use: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(prefix);
  try { return await use(join(directory, "payload")); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

/** Validate the opened source before any destination directories or staging files are created. */
export async function payloadSize(source: FileHandle, limit: number): Promise<number> {
  const info = await source.stat();
  if (!info.isFile()) throw new Error("Transfer requires a regular file");
  if (info.size > limit) throw new Error("File exceeds maxTransferBytes");
  return info.size;
}

/** Stream a bounded regular file, optionally hashing and copying the same bytes to private staging. */
async function readPayload(source: FileHandle, limit: number, signal?: AbortSignal, copyTo?: string,
  progress?: Progress, hash?: Hash): Promise<number> {
  checkAbort(signal);
  const initialSize = await payloadSize(source, limit);
  // A regular file's reported size can change, or start at zero on a virtual filesystem.
  const buffer = Buffer.allocUnsafe(Math.min(128 * 1024, Math.max(4096, initialSize + 1), limit + 1));
  let size = 0;
  const copy = copyTo === undefined ? undefined : await open(copyTo, "wx", 0o600);
  try {
    progress?.(0, initialSize);
    for (;;) {
      checkAbort(signal);
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, limit - size + 1), null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > limit) throw new Error("File grew beyond maxTransferBytes");
      const bytes = buffer.subarray(0, bytesRead);
      hash?.update(bytes);
      if (copy) await copy.writeFile(bytes);
      progress?.(size, initialSize);
    }
    checkAbort(signal);
    return size;
  } finally { await copy?.close(); }
}

export async function hashPayload(source: FileHandle, limit: number, signal?: AbortSignal, copyTo?: string, progress?: Progress) {
  const hash = createHash("sha256");
  const size = await readPayload(source, limit, signal, copyTo, progress, hash);
  return { size, sha256: hash.digest("hex") };
}

/** The local transport writes exclusively to staging; its caller owns verification and commit. */
export async function copyPayload(source: string, destination: string, limit: number, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  const handle = await open(source, READ_PAYLOAD);
  try { await readPayload(handle, limit, signal, destination); }
  finally { await handle.close(); }
}
