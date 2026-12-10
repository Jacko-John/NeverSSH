/** Share skill name resolution and resource reads between project and personal catalogs. */
import { posix } from "node:path";
import { z } from "zod";
import { cleanString } from "../config";
import { checkAbort, ToolError } from "../errors";
import type { SshTransport } from "../ssh/transport";
import { SharedOperation } from "../ssh/shared-operation";
import type { LocalProfile, SkillRead, SkillSummary } from "./types";
import { localProfileSchema, remoteSkillSchema, within, type RemoteContext } from "./wire";

const metadataSchema = z.object({ name: cleanString.trim().min(1).max(64), description: cleanString.trim().min(1).max(1024) });

type CatalogOwner = {
  id?: string; connectionId: string; root: string; skills: ReadonlyMap<string, SkillSummary>;
};
type SkillTransport = Pick<SshTransport, "run" | "isReady"> & {
  get(id: string): { link: { execution: "local" | "remote" } };
};

/** Keep names printable and reserve the namespace separator without changing ordinary names. */
function shortSkillName(skill: SkillSummary): string {
  return encodeURIComponent(skill.name);
}

/** Distinguish same-named project and shared skills without exposing storage paths. */
function scopedSkillName(root: string, skill: SkillSummary): string {
  const scope = within(root, skill.directory) ? "project" : "shared";
  return `${scope}@${shortSkillName(skill)}`;
}

/** Build one bounded catalog before publishing or replacing any workspace state. */
export function skillCatalog(root: string, files: RemoteContext["skill_files"], warnings: string[]): SkillSummary[] {
  const skills: SkillSummary[] = [];
  for (const file of files) {
    try {
      const metadata = metadataSchema.parse(Bun.YAML.parse(file.content));
      skills.push({ ...metadata, callName: "", path: file.path, directory: posix.dirname(file.path), scope: file.scope });
    } catch {
      warnings.push(`Skill metadata is invalid or missing name/description: ${file.path}`);
    }
  }
  const counts = new Map<string, number>();
  for (const skill of skills) {
    const name = shortSkillName(skill);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const names = new Set<string>();
  for (const skill of skills) {
    const name = shortSkillName(skill);
    const base = (counts.get(name) ?? 0) > 1 ? scopedSkillName(root, skill) : name;
    let candidate = base;
    let suffix = 2;
    while (names.has(candidate)) candidate = `${base}-${suffix++}`;
    names.add(candidate);
    skill.callName = candidate;
  }
  return skills;
}

/** Check the selected source again after I/O in case its catalog was refreshed. */
export async function readCatalogSkill(ssh: SkillTransport, owner: CatalogOwner, selected: string,
  resource: string, signal?: AbortSignal): Promise<SkillRead> {
  checkAbort(signal);
  const refresh = owner.id ? "ssh_workspace_open" : "ssh_connect";
  const skill = owner.skills.get(selected);
  if (!skill) {
    const matches = [...owner.skills.values()].filter((entry) => shortSkillName(entry) === selected);
    if (matches.length > 1) {
      const choices = matches.slice(0, 8).map((entry) => entry.callName).join(", ");
      throw new ToolError("SKILL_AMBIGUOUS", `Use a skill name from the catalog: ${choices}`);
    }
    throw new ToolError("SKILL_NOT_FOUND", "Refresh the catalog with " + refresh + " and use a listed skill name");
  }
  const value = remoteSkillSchema.parse(await ssh.run(owner.connectionId, "workspace_skill_read", {
    path: skill.path, resource,
  }, owner.root, signal));
  checkAbort(signal);
  if (!ssh.isReady(owner.connectionId)) throw new ToolError("CONNECTION_LOST", "The skill connection is closed");
  if (owner.skills.get(selected)?.path !== skill.path) {
    throw new ToolError("SKILL_CATALOG_CHANGED", "The skill catalog was refreshed during this read. Retry with the skill name from the current catalog.");
  }
  if (value.directory !== skill.directory || !within(skill.directory, value.path)) {
    throw new ToolError("SKILL_PATH_CHANGED", "The skill directory changed. Refresh the catalog with " + refresh);
  }
  const { execution } = ssh.get(owner.connectionId).link;
  return { ...value, ...(owner.id && { workspace_id: owner.id }), connection_id: owner.connectionId, name: selected, execution };
}

type PersonalCatalog = CatalogOwner & { loading?: SharedOperation<LocalProfile> };

/** Bind personal skills to their local process connection without allocating a project workspace. */
export class LocalProfiles {
  private readonly catalogs = new WeakMap<ReturnType<SshTransport["get"]>, PersonalCatalog>();
  constructor(private readonly ssh: SshTransport) {}

  private catalog(id: string): PersonalCatalog {
    const connection = this.ssh.get(id);
    if (!this.ssh.isReady(id)) throw new ToolError("CONNECTION_LOST", "The skill connection is closed");
    if (connection.link.execution !== "local") {
      throw new ToolError("INVALID_SCOPE", "Use a workspace_id from ssh_workspace_open to read skills on an SSH host");
    }
    let catalog = this.catalogs.get(connection);
    if (!catalog) {
      catalog = { connectionId: id, root: posix.join(this.ssh.cwd(id), ".neverssh"), skills: new Map() };
      this.catalogs.set(connection, catalog);
    }
    return catalog;
  }

  /** Concurrent connects share one refresh. Failed or cancelled refreshes preserve the last catalog. */
  async load(id: string, signal: AbortSignal): Promise<LocalProfile> {
    checkAbort(signal);
    const catalog = this.catalog(id);
    let load = catalog.loading;
    if (!load || load.controller.signal.aborted) {
      load = new SharedOperation(async sharedSignal => {
        try {
          const value = localProfileSchema.parse(await this.ssh.run(id, "local_profile", {}, undefined, sharedSignal));
          checkAbort(sharedSignal);
          if (!this.ssh.isReady(id)) throw new ToolError("CONNECTION_LOST", "The skill connection is closed");
          const skills = skillCatalog(catalog.root, value.skill_files, value.warnings);
          catalog.skills = new Map(skills.map(skill => [skill.callName, skill]));
          return { instructions: value.instructions, skills, warnings: value.warnings };
        } finally {
          if (catalog.loading === load) delete catalog.loading;
        }
      });
      catalog.loading = load;
    }
    return load.wait(signal);
  }

  read(id: string, selected: string, resource: string, signal?: AbortSignal): Promise<SkillRead> {
    return readCatalogSkill(this.ssh, this.catalog(id), selected, resource, signal);
  }
}
