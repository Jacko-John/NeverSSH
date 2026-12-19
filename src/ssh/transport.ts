/** Manage worker connections, shared startup, and cleanup across transports. */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { connectSchema, MAX_HOST_ALIASES, processAddress, targetAllowed, type Config, type Endpoint, type SshTarget } from "../config";
import type { RemoteChannel, RemoteResult } from "./request-channel";
import { checkAbort, ToolError } from "../errors";
import { ShortIds } from "../ids";
import { sftpOptions, sshEnvironment, sshFailure, sshOptions, type ResolvedSshTarget } from "./openssh";
import { resolveTarget, type ResolvedTarget } from "./targets";
import { startAdapter } from "./process";
import { proxyCommand, tunnelEnvironment } from "./proxy-command";
import { AdapterDiscovery } from "./adapter-discovery";
import type { DiscoveredHost } from "./discovery";
import { isLocalHost, startLocalWorker } from "./local";
import { copyLocalTransfer, sftpCommand, type TransferAction } from "../files/transfer-io";
import { WorkerClient, WORKER_BOOTSTRAP, type CleanupStatus } from "./worker-client";
import { SharedOperation } from "./shared-operation";
import { WaitBudget } from "./wait-queue";

export type { RemoteResult } from "./request-channel";

/** Internal connection metadata for lifecycle management and host-list formatting. */
export type ConnectionSummary = Endpoint & { connection_id: string };
export type ConnectResult = ConnectionSummary & { direct_host: boolean };
export type HostEntry =
  | (DiscoveredHost & { kind: "host"; status: "available" })
  | (ConnectionSummary & { kind: "host" | "connection"; status: "connected" | "lost"; label?: string });

export function isConnectionHandle(value: string): boolean {
  return /^conn_[a-f0-9]{8}$/.test(value);
}

const MAX_CONNECTIONS = 64;
const CLOSE_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 6_000;
const SFTP_STOP_TIMEOUT_MS = 2_000;

type WorkerLink = { kind: "local"; execution: "local" } | {
  kind: "process"; execution: "remote"; stop: () => void;
} | {
  kind: "ssh"; execution: "remote"; master: ChildProcess; socket: string; supportedOptions: ReadonlySet<string>;
  proxied: boolean;
};
type Connection = {
  id: string;
  target: SshTarget;
  endpoint: Endpoint;
  key: string;
  link: WorkerLink;
  published: boolean;
  state: "ready" | "draining" | "lost" | "closing" | "closed";
  worker: WorkerClient;
  waitBudget: WaitBudget;
  cleanup: CleanupStatus;
  transferCleanupUnconfirmed: boolean;
  admission: AbortController;
  lifetime: AbortController;
  transferRequests: Set<Promise<void>>;
  sftpProbe?: SharedOperation<void> | true;
  closing?: Promise<void>;
};

// Closing a lost connection releases its processes but retains its explicit-reconnect requirement.
type LostBinding = Pick<Connection, "id" | "target" | "endpoint" | "cleanup"> & {
  state: "lost";
  execution: WorkerLink["execution"];
};

/** Quote the fixed Python bootstrap for the remote POSIX shell. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Keep ready connections without idle expiry until explicit close, transport loss, or MCP shutdown. */
export class SshTransport {
  private connections = new Map<string, Connection>();
  private reusable = new Map<string, Connection>();
  private hostBindings = new Map<string, Connection | LostBinding>();
  private readonly hostCapacity: number;
  private connectingHosts = 0;
  private pending = new Map<string, SharedOperation<Connection>>();
  private readonly ids = new ShortIds();
  private directory = mkdtemp("/tmp/neverssh-");
  private lifetime = new AbortController();
  private closed = false;

  constructor(readonly config: Config, private readonly adapters = new AdapterDiscovery()) {
    const specs = Object.values(config.targets);
    const discovered = specs.some(spec => spec.discover) ? MAX_HOST_ALIASES : 0;
    this.hostCapacity = MAX_HOST_ALIASES + Number(config.local) + specs.length + discovered;
  }

  /** Retain lost/closed handles for explicit cleanup and previously collected job output. */
  get(id: string): Connection {
    const connection = this.connections.get(id);
    if (!connection) {
      throw new ToolError("CONNECTION_NOT_FOUND", "Connection does not exist in this MCP instance");
    }
    return connection;
  }

  /** Check one handle without constructing a summary of every ready connection. */
  isReady(id: string): boolean {
    return !this.closed && this.connections.get(id)?.state === "ready";
  }

  /** Only internal staging cleanup can use a draining connection. */
  private ready(id: string, allowDraining = false): Connection {
    const connection = this.get(id);
    if (this.closed) {
      throw new ToolError("CONNECTION_LOST", "Transport is shutting down");
    }
    if (connection.state !== "ready" && !(allowDraining && connection.state === "draining")) {
      throw new ToolError("CONNECTION_LOST", `Connection is ${connection.state}; reconnect with host(action="connect") to obtain a ready handle`);
    }
    return connection;
  }

  private hostKey(host: string): string {
    if (isLocalHost(host, this.config.local)) return "local";
    const normalized = host.toLowerCase();
    const address = processAddress(normalized);
    if (address?.name !== undefined) {
      const key = this.adapters.key(address.alias, address.name);
      // A refresh can give a connected resource a different short address.
      if (key && !targetAllowed(this.config, { host }, { host, user: null, port: null })) {
        throw new ToolError("TARGET_DENIED", "Target is outside the configured access policy");
      }
      if (key) return key;
    }
    return `host:${normalized}`;
  }

  private lostBindingById(id: string): LostBinding | undefined {
    for (const bound of this.hostBindings.values()) {
      if (bound.id === id && !("worker" in bound)) return bound;
    }
    return undefined;
  }

  /** Report whether a known or retained-lost connection handle belongs to local or remote execution. */
  execution(id: string): WorkerLink["execution"] {
    const connection = this.connections.get(id);
    if (connection) return connection.link.execution;
    const retained = this.lostBindingById(id);
    if (retained) return retained.execution;
    throw new ToolError("CONNECTION_NOT_FOUND", "Connection does not exist in this MCP instance");
  }

  /** Return the idempotent close summary if a closed lost handle was evicted from the active connection table. */
  retainedLostClose(id: string): RemoteResult | undefined {
    if (this.connections.has(id)) return undefined;
    const retained = this.lostBindingById(id);
    return retained ? { connection_id: id, remote_cleanup: retained.cleanup } : undefined;
  }

  /** Only clean shutdown permits lazy reconnection. A newer explicit binding always wins. */
  private releaseHostBindings(connection: Connection, lost: boolean): void {
    for (const [host, bound] of this.hostBindings) {
      if (bound !== connection) continue;
      if (lost) {
        this.hostBindings.set(host, {
          state: "lost", id: connection.id, target: connection.target, endpoint: connection.endpoint,
          execution: connection.link.execution, cleanup: connection.cleanup,
        });
      } else this.hostBindings.delete(host);
    }
  }

  /** Retire admission/reuse immediately, but preserve SSH for owned transfer cleanup. */
  beginDrain(id: string): void {
    const connection = this.get(id);
    if (connection.state !== "ready") return;
    connection.state = "draining";
    if (this.reusable.get(connection.key) === connection) this.reusable.delete(connection.key);
    connection.admission.abort(new ToolError("OPERATION_CANCELLED", "Connection is closing"));
  }

  /** Connect explicitly (or reuse an existing ready connection for the resolved endpoint). */
  async connect(target: SshTarget, timeoutSeconds = 60, signal?: AbortSignal, mode: "explicit" | "lazy" = "explicit"): Promise<ConnectResult> {
    connectSchema.parse({ ...target, timeout_seconds: timeoutSeconds });
    const directHost = target.user === undefined && target.port === undefined;
    const key = this.hostKey(target.host);
    // Reserve before awaiting resolution. Existing lost aliases must always be able to reconnect.
    if (directHost && !this.hostBindings.has(key) && this.hostBindings.size + this.connectingHosts >= this.hostCapacity) {
      throw new ToolError("CONNECTION_BUSY", "Host registry is full. Close an unused connection or reconnect and cleanly close a lost host.");
    }
    if (directHost) this.connectingHosts++;
    const timeout = timeoutSeconds * 1000;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new ToolError("CONNECT_TIMEOUT", "Connection preparation exceeded timeout_seconds"));
    }, timeout);
    const combined = AbortSignal.any([this.lifetime.signal, controller.signal, ...(signal ? [signal] : [])]);

    try {
      const connection = await this.connectTarget(target, combined, mode);
      checkAbort(combined);
      this.ready(connection.id);
      connection.published = true;
      if (directHost) this.hostBindings.set(connection.link.kind === "process" ? connection.key : key, connection);
      return {
        connection_id: connection.id,
        host: target.host,
        user: connection.endpoint.user,
        port: connection.endpoint.port,
        direct_host: directHost,
      };
    } finally {
      clearTimeout(timer);
      if (directHost) this.connectingHosts--;
    }
  }

  /** Resolve a host alias or conn_ handle; cold or cleanly closed hosts connect lazily, but lost hosts refuse silent reconnect. */
  async resolveConnection(target: string, signal?: AbortSignal): Promise<string> {
    if (isConnectionHandle(target)) {
      this.ready(target);
      return target;
    }
    const bound = this.hostBindings.get(this.hostKey(target));
    if (bound) {
      if (bound.state === "ready" && bound.published) return bound.id;
      if (bound.state === "lost") {
        throw new ToolError("CONNECTION_LOST",
          `Connection to ${target} was lost. Query retained results with task(action="output") and the original task_id. Inspect the target before retrying commands; reconnect with host(action="connect", target="${target}").`);
      }
      throw new ToolError("CONNECTION_LOST", `Connection to ${target} is ${bound.state}; reconnect with host(action="connect", target="${target}").`);
    }
    const { connection_id } = await this.connect({ host: target }, 60, signal, "lazy");
    return connection_id;
  }

  /** Resolve an already-known connection without triggering lazy connect (for close and task filtering). */
  resolveExistingConnection(target: string): string {
    if (isConnectionHandle(target)) {
      if (this.connections.has(target) || this.lostBindingById(target)) return target;
      throw new ToolError("CONNECTION_NOT_FOUND", "Connection does not exist in this MCP instance");
    }
    const key = this.hostKey(target);
    const bound = this.hostBindings.get(key);
    if (bound) return bound.id;
    const matches = [...this.connections.values()].filter((connection) =>
      connection.state !== "closed" && connection.link.kind === "ssh" && this.hostKey(connection.target.host) === key);
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) {
      throw new ToolError("AMBIGUOUS_TARGET", `Multiple connections exist for ${target}; specify the conn_ handle from host(action="list").`);
    }
    throw new ToolError("CONNECTION_NOT_FOUND", `No active connection for ${target}`);
  }

  /** Combine discovered hosts with live and lost connection records for host(action="list"). */
  hostStatus(discoveredHosts: DiscoveredHost[]): HostEntry[] {
    const entries: HostEntry[] = [];
    const covered = new Set<string>();
    for (const entry of discoveredHosts) {
      const bound = this.hostBindings.get(this.hostKey(entry.host));
      if (bound && ((bound.state === "ready" && bound.published) || bound.state === "lost")) {
        covered.add(bound.id);
        entries.push({
          kind: "host", ...entry, status: bound.state === "ready" ? "connected" : "lost",
          connection_id: bound.id, user: bound.endpoint.user, port: bound.endpoint.port,
        });
      } else {
        entries.push({ kind: "host", ...entry, status: "available" });
      }
    }
    if (!this.closed) {
      // Manually supplied hosts may be absent from discovery even after cleaning up a lost worker.
      for (const connection of [...this.connections.values(), ...this.hostBindings.values()]) {
        if (covered.has(connection.id)) continue;
        if ((connection.state === "ready" && connection.published) || connection.state === "lost") {
          covered.add(connection.id);
          entries.push({
            kind: "connection", connection_id: connection.id, host: connection.target.host,
            user: connection.endpoint.user, port: connection.endpoint.port,
            status: connection.state === "ready" ? "connected" : "lost",
          });
        }
      }
    }
    return entries;
  }

  /** Authorize the effective destination before reusing or starting its connection. */
  private async connectTarget(target: SshTarget, signal: AbortSignal, mode: "explicit" | "lazy"): Promise<Connection> {
    if (this.closed) throw new ToolError("CONNECTION_LOST", "Transport is closed");
    checkAbort(signal);

    const resolved = await resolveTarget(this.config, target, signal);
    if (!targetAllowed(this.config, target, resolved.endpoint)) {
      throw new ToolError("TARGET_DENIED", "Target is outside the configured access policy");
    }
    if (resolved.kind === "process" && resolved.name !== undefined) {
      const selected = await this.adapters.select(resolved.alias, resolved.spec, resolved.name, signal);
      checkAbort(signal);
      resolved.key = selected.key;
      resolved.selector = selected.selector;
      // A cold name may resolve to a previously lost ID after a collision appears or disappears.
      const bound = this.hostBindings.get(selected.key);
      if (mode === "lazy" && bound && bound.state !== "ready") {
        throw new ToolError("CONNECTION_LOST", 'Inspect the previous connection and reconnect with host(action="connect").');
      }
    }
    const existing = this.reusable.get(resolved.key);
    if (existing?.state === "ready") return existing;

    const { key } = resolved;
    let startup = this.pending.get(key);
    if (!startup) {
      startup = new SharedOperation(signal => this.create(resolved, signal).finally(() => this.pending.delete(key)));
      this.pending.set(key, startup);
    }
    return startup.wait(signal);
  }

  /** Evict only closed records; issued IDs remain reserved for this process's lifetime. */
  private allocateId(): string {
    for (const [id, connection] of this.connections) {
      if (connection.state === "closed" && this.connections.size >= MAX_CONNECTIONS) {
        this.connections.delete(id);
      }
    }
    if (this.connections.size + this.pending.size >= MAX_CONNECTIONS) {
      throw new ToolError("CONNECTION_BUSY", "Connection registry is full; close unused connections");
    }

    return `conn_${this.ids.next()}`;
  }

  /** Publish a handle only after the selected worker has completed the shared handshake. */
  private async create(resolved: ResolvedTarget, signal: AbortSignal, attempt = 0): Promise<Connection> {
    const { target, key, endpoint } = resolved;
    const id = this.allocateId();
    const archiveSessionId = id.slice(5);
    let socket: string | undefined;
    let master: ChildProcess | undefined;
    let adapter: ReturnType<typeof startAdapter> | undefined;
    let worker: WorkerClient | undefined;
    const abort = () => {
      worker?.disconnect("Connection preparation cancelled");
      adapter?.stop();
      master?.kill("SIGTERM");
    };
    signal.addEventListener("abort", abort, { once: true });

    try {
      checkAbort(signal);
      let link: WorkerLink;
      let child: ChildProcessWithoutNullStreams;
      if (resolved.kind === "local") {
        link = { kind: "local", execution: "local" };
        child = await startLocalWorker(signal);
        checkAbort(signal);
      } else if (resolved.kind === "process") {
        adapter = startAdapter(resolved.spec, { mode: "worker", target: resolved.selector });
        link = { kind: "process", execution: "remote", stop: adapter.stop };
        child = adapter.child;
      } else {
        socket = `${await this.directory}/${archiveSessionId}`;
        checkAbort(signal);
        master = await this.startMaster(resolved, socket, signal);
        link = { kind: "ssh", execution: "remote", master, socket, supportedOptions: resolved.supportedOptions,
          proxied: !!resolved.proxy };
        child = spawn("ssh", [
          ...sshOptions(this.config, target, socket, false, link.supportedOptions),
          // Do not let a vanished multiplexing socket trigger a direct connection.
          ...(link.proxied ? ["-o", "ProxyCommand=false"] : []),
          target.host, `exec python3 -I -B -u -c ${shellQuote(WORKER_BOOTSTRAP)}`,
        ], { stdio: ["pipe", "pipe", "pipe"], env: sshEnvironment() });
      }

      const waitBudget = new WaitBudget();
      worker = new WorkerClient(child, archiveSessionId, (diagnostic) => this.lost(connection, diagnostic), waitBudget);
      const connection: Connection = {
        target, endpoint, key, id, link, worker, waitBudget,
        state: "ready", published: false,
        cleanup: "unconfirmed",
        transferCleanupUnconfirmed: false,
        admission: new AbortController(),
        lifetime: new AbortController(),
        transferRequests: new Set(),
      };
      master?.once("exit", () => this.lost(connection, "SSH transport disconnected"));
      await worker.initialize(this.config, signal);
      checkAbort(signal);
      if (this.closed || connection.state !== "ready") {
        throw new ToolError("CONNECTION_LOST", "Connection closed while preparing the worker");
      }

      this.connections.set(id, connection);
      this.reusable.set(key, connection);
      return connection;
    } catch (error) {
      abort();
      if (socket) await rm(socket, { force: true });
      // No connection handle has been published, so an archived-ID collision can safely retry.
      if (error instanceof ToolError && error.code === "SESSION_ID_EXISTS" && attempt < 8) {
        return this.create(resolved, signal, attempt + 1);
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /** Wait for the private control socket, retaining bounded native SSH diagnostics on failure. */
  private async startMaster({ target, endpoint, supportedOptions, proxy }: ResolvedSshTarget, socket: string, signal: AbortSignal): Promise<ChildProcess> {
    const args = sshOptions(this.config, target, socket, true, supportedOptions);
    const env = sshEnvironment();
    if (proxy) {
      args.push("-o", proxyCommand, "-o", "ProxyUseFdpass=no");
      Object.assign(env, tunnelEnvironment(proxy, endpoint.host, endpoint.port!));
    }
    const child = spawn("ssh", [...args, target.host], {
      stdio: ["ignore", "ignore", "pipe"], env,
    });
    let diagnostic = "";
    let failure: Error | undefined;
    let ended = false;
    child.stderr!.on("data", (chunk: Buffer) => {
      diagnostic = (diagnostic + chunk.toString()).slice(-8192);
    });
    child.on("error", (error) => {
      failure = new ToolError("SSH_UNAVAILABLE", error.message);
      ended = true;
    });
    child.once("exit", () => { ended = true; });

    try {
      const deadline = Date.now() + 20000;
      while (!ended && Date.now() < deadline) {
        checkAbort(signal);
        const socketReady = await stat(socket).then((info) => info.isSocket()).catch(() => false);
        if (socketReady) return child;
        await delay(20);
      }
      throw failure ?? sshFailure(diagnostic.trim() || "SSH connection timed out");
    } catch (error) {
      child.kill("SIGTERM");
      throw error;
    }
  }

  /** Stop owned transfer work and retire reuse without displacing a newer connection. */
  private retire(connection: Connection): void {
    connection.lifetime.abort(new ToolError("CONNECTION_LOST", `Connection is ${connection.state}`));
    delete connection.sftpProbe;
    if (this.reusable.get(connection.key) === connection) this.reusable.delete(connection.key);
  }

  /** Fail attached requests and release owned processes while retaining the handle for later cleanup. */
  private lost(connection: Connection, diagnostic: string): void {
    if (connection.state === "closed") return;
    if (connection.state !== "closing") {
      connection.state = "lost";
      if (connection.link.kind === "ssh") connection.link.master.kill("SIGTERM");
    }
    this.retire(connection);
    connection.worker.disconnect(diagnostic);
    if (connection.link.kind === "process") connection.link.stop();
  }

  /** Open a request within an existing connection; worker admission handles concurrent shutdown. */
  async open(id: string, operation: string, args: RemoteResult, cwd?: string, signal?: AbortSignal): Promise<RemoteChannel> {
    const connection = this.ready(id);
    const operationSignal = this.requestSignal(connection, signal, false);
    return connection.worker.open(operation, args, cwd ?? connection.worker.home, operationSignal);
  }

  /** Stop admitted waits and one-shot requests at drain; only cleanup outlives ordinary admission. */
  private requestSignal(connection: Connection, signal: AbortSignal | undefined, allowDraining: boolean): AbortSignal | undefined {
    if (allowDraining) return signal;
    return signal ? AbortSignal.any([signal, connection.admission.signal]) : connection.admission.signal;
  }

  /** One-shot requests return one result; command callers consume their channel directly. */
  async run(id: string, operation: string, args: RemoteResult = {}, cwd?: string, signal?: AbortSignal, timeoutMs = 30000,
    allowDraining = false): Promise<RemoteResult> {
    const connection = this.ready(id, allowDraining);
    const operationSignal = this.requestSignal(connection, signal, allowDraining);
    const channel = await connection.worker.open(operation, args, cwd ?? connection.worker.home, operationSignal);
    return channel.collect(this.config.maxFileBytes, operationSignal, timeoutMs);
  }

  /** Return the default directory captured during the worker handshake. */
  cwd(id: string): string {
    return this.get(id).worker.home;
  }

  /** Reject unsupported transfers before task admission, staging or local payload access. */
  private transferConnection(id: string, allowDraining = false) {
    const connection = this.ready(id, allowDraining);
    if (connection.link.kind === "process") {
      throw new ToolError("TRANSFER_UNSUPPORTED", "Process targets do not support transfer. Use the file tools for text.");
    }
    return connection;
  }

  /** Background transfers also observe connection loss during local staging or verification. */
  transferSignal(id: string): AbortSignal {
    return this.transferConnection(id).lifetime.signal;
  }

  /** Share subsystem discovery while each caller cancels only its own wait. */
  async prepareSftp(id: string, signal?: AbortSignal): Promise<void> {
    const connection = this.transferConnection(id);
    checkAbort(signal);
    let probe = connection.sftpProbe;
    if (connection.link.execution === "local" || probe === true) return;
    if (!probe || probe.controller.signal.aborted) {
      probe = new SharedOperation(signal => this.sftp(id, ["pwd"], signal).then(
        () => { if (connection.sftpProbe === probe) connection.sftpProbe = true; },
        (error) => {
          if (connection.sftpProbe === probe) delete connection.sftpProbe;
          if (error instanceof ToolError &&
              ["SFTP_UNAVAILABLE", "SFTP_TIMEOUT", "OPERATION_CANCELLED", "CONNECTION_LOST"].includes(error.code)) {
            throw error;
          }
          throw new ToolError("SFTP_UNAVAILABLE",
            "SFTP is unavailable on this connection; enable the remote SFTP subsystem");
        },
      ));
      connection.sftpProbe = probe;
    }

    try {
      await probe.wait(signal);
    } finally {
      // SFTP cancellation returns after its subprocess and process group have been reaped.
      if (probe.controller.signal.aborted) await probe.promise.catch(() => {});
    }
  }

  /** Move staged bytes using the selected connection, with the same lifetime and deadline. */
  async transfer(id: string, action: TransferAction, signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
    const cleanup = action.op === "rm";
    const connection = this.transferConnection(id, cleanup);
    if (connection.link.execution === "remote") {
      return this.sftp(id, [sftpCommand(action)], signal, timeoutMs, cleanup);
    }
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new ToolError("TRANSFER_TIMEOUT", "Local transfer exceeded its time limit")), timeoutMs);
    const signals = [this.lifetime.signal, connection.lifetime.signal, deadline.signal];
    const request = this.requestSignal(connection, signal, cleanup);
    if (request) signals.push(request);
    const completion = copyLocalTransfer(action, this.config.maxTransferBytes, AbortSignal.any(signals));
    connection.transferRequests.add(completion);
    try { await completion; }
    finally {
      clearTimeout(timer);
      connection.transferRequests.delete(completion);
    }
  }

  /** Run a batch of SFTP commands over the existing ControlMaster instead of the worker protocol. */
  async sftp(id: string, commands: string[], signal?: AbortSignal, timeoutMs = 120000, allowDraining = false): Promise<void> {
    const connection = this.transferConnection(id, allowDraining);
    const link = connection.link;
    if (link.kind !== "ssh") throw new ToolError("SFTP_UNAVAILABLE", "Local connections transfer files directly");
    const operationSignal = this.requestSignal(connection, signal, allowDraining);
    const combined = AbortSignal.any([this.lifetime.signal, connection.lifetime.signal, ...(operationSignal ? [operationSignal] : [])]);
    checkAbort(combined);
    const child = spawn("sftp", [
      ...sftpOptions(this.config, connection.target, link.socket, link.supportedOptions),
      ...(link.proxied ? ["-o", "ProxyCommand=false"] : []),
      "-q", "-b", "-", connection.target.host,
    ], { stdio: ["pipe", "pipe", "pipe"], env: sshEnvironment(), detached: true });
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
    child.stdout!.on("data", () => {});
    child.stdin!.on("error", () => {});

    const completion = new Promise<void>((resolve, reject) => {
      let failure: Error | undefined;
      let settled = false;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      const kill = (kind: NodeJS.Signals) => {
        if (child.pid !== undefined) {
          try { process.kill(-child.pid, kind); return; }
          catch { /* The process may have exited before receiving the signal. */ }
        }
        child.kill(kind);
      };
      const stop = (error: Error) => {
        if (settled || failure) return;
        failure = error;
        kill("SIGTERM");
        escalation = setTimeout(() => kill("SIGKILL"), SFTP_STOP_TIMEOUT_MS);
      };
      const abort = () => {
        try { checkAbort(combined); }
        catch (error) { stop(error instanceof Error ? error : new ToolError("OPERATION_CANCELLED", "SFTP transfer cancelled")); }
      };
      const timer = setTimeout(() => stop(new ToolError("SFTP_TIMEOUT", "SFTP transfer exceeded its time limit")), timeoutMs);
      child.once("error", (error) => { failure ??= new ToolError("SFTP_UNAVAILABLE", error.message); });
      child.once("close", (code) => {
        settled = true;
        // A failed parent may exit before its SSH child; do not leave that process group running.
        if (failure || code !== 0) kill("SIGKILL");
        clearTimeout(timer);
        clearTimeout(escalation);
        combined.removeEventListener("abort", abort);
        if (failure) reject(failure);
        else if (code === 0) resolve();
        else reject(new ToolError("SFTP_FAILED", stderr.trim() || `sftp exited with code ${code}`));
      });
      combined.addEventListener("abort", abort, { once: true });
      if (combined.aborted) abort();
      child.stdin!.end(commands.join("\n") + "\n");
    });
    connection.transferRequests.add(completion);
    try { await completion; }
    finally { connection.transferRequests.delete(completion); }
  }

  /** Expose the compact public identity, keeping process and protocol details internal. */
  private summary(connection: Connection): ConnectionSummary {
    return {
      connection_id: connection.id,
      host: connection.target.host,
      user: connection.endpoint.user,
      port: connection.endpoint.port,
    };
  }

  /** List ready connections using local records; unavailable handles remain internal for cleanup. */
  sessions(): { sessions: ConnectionSummary[] } {
    if (this.closed) return { sessions: [] };
    const sessions = [...this.connections.values()]
      .filter((connection) => connection.state === "ready" && connection.published)
      .map((connection) => this.summary(connection));
    return { sessions };
  }

  /** Close a connection and cancel its active work, sharing cleanup with repeated callers. */
  async closeConnection(id: string, transferCleanupConfirmed = true): Promise<RemoteResult> {
    const retained = this.retainedLostClose(id);
    if (retained) return retained;
    const connection = this.get(id);
    if (!transferCleanupConfirmed) this.markTransferCleanupUnconfirmed(id);
    await this.beginClose(connection, CLOSE_TIMEOUT_MS);
    return { connection_id: id, remote_cleanup: connection.cleanup };
  }

  /** Retain cleanup uncertainty for the connection even after the task result is evicted. */
  markTransferCleanupUnconfirmed(id: string): void {
    const connection = this.connections.get(id);
    if (connection) {
      connection.transferCleanupUnconfirmed = true;
      connection.cleanup = "unconfirmed";
    }
  }

  /** Stop admission once and share the cleanup operation with explicit close and process shutdown. */
  private beginClose(connection: Connection, timeout: number): Promise<void> {
    if (!connection.closing) {
      const wasLost = connection.state === "lost";
      connection.state = "closing";
      this.retire(connection);
      connection.closing = this.finishConnection(connection, timeout, wasLost);
    }
    return connection.closing;
  }

  /** Release local resources even when the peer cannot confirm its own cleanup. */
  private async finishConnection(connection: Connection, timeout: number, wasLost: boolean): Promise<void> {
    try {
      const cleanup = await connection.worker.shutdown(timeout);
      connection.cleanup = connection.transferCleanupUnconfirmed ? "unconfirmed" : cleanup;
    } finally {
      await Promise.allSettled([...connection.transferRequests]);
      connection.worker.disconnect("Connection closed");
      if (connection.link.kind === "process") connection.link.stop();
      this.releaseHostBindings(connection, wasLost || connection.cleanup !== "confirmed");
      connection.state = "closed";
      if (connection.link.kind === "ssh") {
        connection.link.master.kill("SIGTERM");
        await rm(connection.link.socket, { force: true });
      }
    }
  }

  /** Stop admission, abort unfinished startups, then close every retained connection. */
  async close(): Promise<void> {
    this.closed = true;
    this.lifetime.abort();
    for (const pending of this.pending.values()) pending.controller.abort();
    await this.adapters.close();
    await Promise.allSettled([...this.pending.values()].map((pending) => pending.promise));
    await Promise.allSettled([...this.connections.values()].map((connection) => this.beginClose(connection, SHUTDOWN_TIMEOUT_MS)));
    await rm(await this.directory, { recursive: true, force: true });
  }
}
