/** Carry staged file operations over SFTP or directly through the local filesystem. */
import { unlink } from "node:fs/promises";
import { checkAbort } from "../errors";
import { copyPayload } from "./staging";

export type TransferAction =
  | { op: "put" | "get"; source: string; destination: string }
  | { op: "rm"; path: string };

/** Escape one SFTP batch argument; CR/LF cannot be represented in a batch line. */
function sftpQuote(value: string): string {
  if (value.includes("\n") || value.includes("\r")) throw new Error("SFTP transfer paths cannot contain newlines");
  return value.replace(/([\\\s"'*?[\]!#])/g, "\\$1");
}

export function sftpCommand(action: TransferAction): string {
  if (action.op === "rm") return `rm ${sftpQuote(action.path)}`;
  return `${action.op} ${sftpQuote(action.source)} ${sftpQuote(action.destination)}`;
}

export async function copyLocalTransfer(action: TransferAction, limit: number, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  if (action.op === "rm") return unlink(action.path);
  await copyPayload(action.source, action.destination, limit, signal);
}
