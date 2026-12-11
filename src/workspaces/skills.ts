/** Share skill catalog naming and selection between project workspaces and personal profiles. */
import { posix } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { cleanString } from "../config";
import { checkAbort, ToolError } from "../errors";
import type { SshTransport } from "../ssh/transport";
import type { SkillRead, SkillSummary } from "./types";
import { remoteSkillSchema, within, type RemoteContext } from "./wire";

const metadataSchema = z.object({ name: cleanString.trim().min(1).max(64), description: cleanString.trim().min(1).max(1024) });

type WorkspaceCatalogOwner = {
  id: string; connectionId: string; root: string; skills: ReadonlyMap<string, SkillSummary>;
};
type SkillTransport = Pick<SshTransport, "run" | "isReady"> & {
  get(id: string): { link: { execution: "local" | "remote" } };
};

/** Keep names printable and reserve the namespace separator without changing ordinary names. */
export function shortSkillName(skill: SkillSummary): string {
  return encodeURIComponent(skill.name);
}

/** Distinguish same-named project and shared skills without exposing storage paths. */
function scopedSkillName(root: string, skill: SkillSummary): string {
  const scope = within(root, skill.directory) ? "project" : "shared";
  return `${scope}@${shortSkillName(skill)}`;
}

/** Build one bounded catalog before publishing or replacing any workspace or profile state. */
export function skillCatalog(root: string, files: RemoteContext["skill_files"], warnings: string[]): SkillSummary[] {
  const skills: SkillSummary[] = [];
  for (const file of files) {
    try {
      const metadata = metadataSchema.parse(parseYaml(file.content, { maxAliasCount: 25 }));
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

/** Match an exact registered callName, reporting ambiguity when a bare name maps to multiple sources. */
export function selectCatalogSkill(
  skills: ReadonlyMap<string, SkillSummary>,
  selected: string,
  refreshHint: string,
): SkillSummary {
  const skill = skills.get(selected);
  if (skill) return skill;
  const matches = [...skills.values()].filter((entry) => shortSkillName(entry) === selected);
  if (matches.length > 1) {
    const choices = matches.slice(0, 8).map((entry) => entry.callName).join(", ");
    throw new ToolError("SKILL_AMBIGUOUS", `Use a skill name from the catalog: ${choices}`);
  }
  throw new ToolError("SKILL_NOT_FOUND", `Refresh the catalog with ${refreshHint} and use a listed skill name`);
}

/** Check the selected source again after I/O in case its catalog was refreshed. */
export async function readCatalogSkill(ssh: SkillTransport, owner: WorkspaceCatalogOwner, selected: string,
  resource: string, signal?: AbortSignal): Promise<SkillRead> {
  checkAbort(signal);
  const skill = selectCatalogSkill(owner.skills, selected, "workspace_open");
  const value = remoteSkillSchema.parse(await ssh.run(owner.connectionId, "workspace_skill_read", {
    path: skill.path, resource,
  }, owner.root, signal));
  checkAbort(signal);
  if (!ssh.isReady(owner.connectionId)) throw new ToolError("CONNECTION_LOST", "The skill connection is closed");
  if (owner.skills.get(selected)?.path !== skill.path) {
    throw new ToolError("SKILL_CATALOG_CHANGED", "The skill catalog was refreshed during this read. Retry with the skill name from the current catalog.");
  }
  if (value.directory !== skill.directory || !within(skill.directory, value.path)) {
    throw new ToolError("SKILL_PATH_CHANGED", "The skill directory changed. Refresh the catalog with workspace_open");
  }
  const { execution } = ssh.get(owner.connectionId).link;
  return { ...value, workspace_id: owner.id, name: selected, execution };
}
