/** Read a bounded slice of a directory using standard Node and Bun directory streams. */
import { opendirSync } from "node:fs";

/** The extra entry distinguishes an exact fit from truncation without scanning the rest. */
export function boundedEntries(directory: string, warnings: string[], limit: number): string[] {
  if (limit <= 0) return [];
  try {
    const stream = opendirSync(directory);
    try {
      const entries: string[] = [];
      for (;;) {
        const entry = stream.readSync();
        if (!entry) return entries.sort();
        if (entry.name === "." || entry.name === "..") continue;
        if (entries.length === limit) {
          warnings.push(`Directory scan truncated after ${limit} entries: ${directory}`);
          return entries.sort();
        }
        entries.push(entry.name);
      }
    } finally {
      stream.closeSync();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      warnings.push(`Cannot scan ${directory}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return [];
  }
}
