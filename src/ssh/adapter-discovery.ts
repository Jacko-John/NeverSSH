/** A read-only, short-lived invocation of a trusted process adapter. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { adapterIdField, adapterNameField, cleanString, MAX_HOST_ALIASES, type ProcessTarget } from "../config";
import { bounded, checkAbort, ToolError } from "../errors";
import { startAdapter } from "./process";
import { SharedOperation } from "./shared-operation";

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const inventorySchema = z.strictObject({
  hosts: z.array(z.strictObject({
    id: adapterIdField,
    name: adapterNameField.optional(),
    label: cleanString.max(256).refine(text => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)).optional(),
    ref: cleanString.max(4096).optional(),
  })),
  incomplete: z.boolean().optional(),
});
type RawInventory = z.output<typeof inventorySchema>;
type Inventory = ReturnType<typeof nameHosts>;

/** Reserve real names first. Only collisions need a suffix, independent of scan order. */
function nameHosts(inventory: RawInventory) {
  const hosts = inventory.hosts.map(row => ({
    ...row, name: (row.name ?? row.id).toLowerCase(),
  }));
  const taken = new Set<string>();
  const duplicate = new Set<string>();
  for (const { name } of hosts) {
    if (taken.has(name)) duplicate.add(name);
    taken.add(name);
  }
  if (duplicate.size) {
    hosts.sort((a, b) => a.id.localeCompare(b.id, "en"));
    for (const row of hosts) {
      if (!duplicate.has(row.name)) continue;
      const digest = createHash("sha256").update(row.id.toLowerCase()).digest("hex");
      let length = 4;
      while (taken.has(`${row.name}-${digest.slice(0, length)}`)) {
        length += 2;
        if (length > 30) throw new ToolError("DISCOVERY_FAILED", "Cannot disambiguate adapter names.");
      }
      row.name += `-${digest.slice(0, length)}`;
      taken.add(row.name);
    }
  }
  return { hosts, ambiguous: duplicate, incomplete: inventory.incomplete };
}

function parseInventory(bytes: Buffer): Inventory {
  let inventory: RawInventory;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value = JSON.parse(text);
    // Reject overlong lists before the schema allocates a diagnostic per bad row.
    if (Array.isArray(value?.hosts) && value.hosts.length > MAX_HOST_ALIASES) throw new RangeError();
    inventory = inventorySchema.parse(value);
  } catch {
    // Even parser diagnostics may quote credentials from a malformed response.
    throw new ToolError("DISCOVERY_FAILED", "Invalid adapter inventory. Check the discovery protocol.");
  }
  const ids = inventory.hosts.map(host => host.id.toLowerCase());
  if (new Set(ids).size !== ids.length) {
    throw new ToolError("DISCOVERY_FAILED", "Adapter returned duplicate host IDs.");
  }
  return nameHosts(inventory);
}

async function query(spec: ProcessTarget, signal: AbortSignal): Promise<Inventory> {
  checkAbort(signal);
  // spawn can reject argv synchronously (E2BIG) or emit an asynchronous error.
  const environmentError = "Check the Inspire CLI or pass --inspire-python with its Python 3.11+ interpreter.";
  const launchError = new ToolError("DISCOVERY_FAILED", spec.builtin ? environmentError : "Cannot start adapter. Check its executable and arguments.");
  if (!spec.command) throw launchError;
  let adapter: ReturnType<typeof startAdapter>;
  try { adapter = startAdapter(spec, { mode: "discover" }); }
  catch { throw launchError; }
  const { child, killGroup } = adapter;
  const chunks: Buffer[] = [];
  let size = 0;
  const complete = new Promise<void>((resolve, reject) => {
    child.once("error", () => reject(launchError));
    child.stdout.once("error", () => reject(new ToolError("DISCOVERY_FAILED", "Cannot read adapter inventory.")));
    child.once("close", code => {
      if (code === 0) return resolve();
      if (spec.builtin && code === 78) return reject(launchError);
      if (spec.builtin && code === 77) {
        return reject(new ToolError("DISCOVERY_FAILED",
          "Inspire authentication failed. Run inspire login --account <alias>. If login is unavailable, update the CLI or use --inspire-python."));
      }
      const message = spec.builtin ? "Check Inspire login, workspace access and proxy settings." : "Adapter failed. Check its configuration and login.";
      reject(new ToolError("DISCOVERY_FAILED", message));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        reject(new ToolError("DISCOVERY_FAILED", "Adapter inventory exceeds 2 MiB."));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.stdin.end();
  });
  try {
    await bounded(complete, TIMEOUT_MS, "DISCOVERY_TIMEOUT", "Adapter discovery timed out.", signal);
    return parseInventory(Buffer.concat(chunks, size));
  } finally {
    if (child.exitCode === null && child.signalCode === null) killGroup();
  }
}

/** Keep only public name-to-ID bindings, never private references or connection credentials. */
export class AdapterDiscovery {
  private readonly pending = new Map<ProcessTarget, SharedOperation<Inventory>>();
  private readonly bindings = new Map<string, Map<string, string>>();
  private closed = false;

  private async read(spec: ProcessTarget, signal?: AbortSignal): Promise<Inventory> {
    checkAbort(signal);
    if (this.closed) throw new ToolError("OPERATION_CANCELLED", "Discovery is closed.");
    let scan = this.pending.get(spec);
    if (!scan || scan.controller.signal.aborted) {
      scan = new SharedOperation(owner => query(spec, owner).finally(() => {
        if (this.pending.get(spec) === scan) this.pending.delete(spec);
      }));
      this.pending.set(spec, scan);
    }
    return scan.wait(signal);
  }

  /** Connections and lost records follow the immutable ID through name collisions. */
  key(alias: string, name: string): string | undefined {
    const id = this.bindings.get(alias)?.get(name);
    return id === undefined ? undefined : `adapter:${alias}/${id}`;
  }

  async list(alias: string, spec: ProcessTarget, signal?: AbortSignal): Promise<Inventory> {
    const inventory = await this.read(spec, signal);
    this.bindings.set(alias, new Map(inventory.hosts.map(row => [row.name, row.id.toLowerCase()])));
    return inventory;
  }

  /** Recheck a cold target against the ID last shown to this client. */
  async select(alias: string, spec: ProcessTarget, name: string, signal: AbortSignal) {
    const expected = this.bindings.get(alias)?.get(name);
    const inventory = await this.read(spec, signal);
    if (inventory.ambiguous.has(name)) {
      throw new ToolError("AMBIGUOUS_TARGET", 'Multiple hosts share this name. Use a suffixed address from host(action="list").');
    }
    const row = inventory.hosts.find(host => host.name === name);
    if (!row) {
      throw new ToolError("INVALID_PROCESS_TARGET", 'Host is not in the current inventory. Refresh with host(action="list").');
    }
    const id = row.id.toLowerCase();
    const bindings = this.bindings.get(alias) ?? new Map<string, string>();
    const current = bindings.get(name);
    if ((expected !== undefined && expected !== id) || (current !== undefined && current !== id)) {
      throw new ToolError("TARGET_CHANGED", 'This name now identifies another host. Refresh with host(action="list") before connecting.');
    }
    if (!bindings.has(name) && bindings.size >= MAX_HOST_ALIASES) {
      throw new ToolError("CONNECTION_BUSY", 'Refresh host(action="list") to update adapter names.');
    }
    bindings.set(name, id);
    this.bindings.set(alias, bindings);
    return { key: this.key(alias, name)!, selector: row.ref ?? row.id };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.bindings.clear();
    const scans = [...this.pending.values()];
    for (const scan of scans) scan.controller.abort();
    await Promise.allSettled(scans.map(scan => scan.promise));
  }
}
