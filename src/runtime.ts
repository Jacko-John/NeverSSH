/** Own the connections, tasks, workspaces, profile, and revision state shared by one client process. */
import type { Config } from "./config";
import { Discovery } from "./ssh/discovery";
import { AdapterDiscovery } from "./ssh/adapter-discovery";
import { FileRevisions } from "./files/revisions";
import { SshTransport } from "./ssh/transport";
import { TaskManager } from "./tasks/manager";
import { WorkspaceManager } from "./workspaces/manager";
import { PersonalProfile } from "./workspaces/profile";
import { TransferTaskManager } from "./files/transfer-tasks";
import { ShortIds } from "./ids";
import type { RemoteResult } from "./ssh/request-channel";

export class Runtime {
  readonly ssh: SshTransport;
  readonly tasks: TaskManager;
  readonly transfers: TransferTaskManager;
  readonly discovery: Discovery;
  readonly workspaces: WorkspaceManager;
  readonly profile: PersonalProfile;
  readonly files = new FileRevisions();
  private closing?: Promise<void>;
  private readonly closingConnections = new Map<string, Promise<RemoteResult>>();

  constructor(readonly config: Config) {
    const adapters = new AdapterDiscovery();
    this.ssh = new SshTransport(config, adapters);
    const taskIds = new ShortIds();
    this.tasks = new TaskManager(this.ssh, taskIds);
    this.transfers = new TransferTaskManager(this.ssh, this.files, taskIds);
    this.discovery = new Discovery(config, adapters);
    this.workspaces = new WorkspaceManager(this.ssh);
    this.profile = new PersonalProfile(config);
  }

  /** Stop transfers while their authenticated SSH connection can still clean up staging. */
  async closeConnection(id: string): Promise<RemoteResult> {
    const retained = this.ssh.retainedLostClose(id);
    if (retained) return retained;
    this.ssh.get(id);
    let pending = this.closingConnections.get(id);
    if (!pending) {
      this.ssh.beginDrain(id);
      this.tasks.requestConnectionClose(id);
      pending = this.transfers.stopConnection(id).then(confirmed => this.ssh.closeConnection(id, confirmed))
        .finally(() => { this.closingConnections.delete(id); });
      this.closingConnections.set(id, pending);
    }
    return pending;
  }

  /** Stop transfers before closing SSH; then retire the Bash task manager. */
  close(): Promise<void> {
    if (!this.closing) {
      for (const connection of this.ssh.sessions().sessions) this.ssh.beginDrain(connection.connection_id);
      this.tasks.requestConnectionClose();
      this.closing = this.transfers.close().finally(() => this.ssh.close()).finally(() => this.tasks.close());
    }
    return this.closing;
  }
}
