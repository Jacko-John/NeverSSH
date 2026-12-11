/** Present scoped project guidance, personal profiles, and lazily loaded skills concisely. */
import { posix } from "node:path";
import type { Instruction, InstructionDelta, ProfileSnapshot, SkillRead, SkillSummary, WorkspaceContext } from "./types";

/** Keep full and incremental guidance consistent about source and scope; revisions stay internal. */
function instructionText(instruction: Instruction): string {
  return `Project instructions: ${instruction.path}\nScope: ${instruction.scope}\n${instruction.content}`;
}

/** Render root guidance and the project catalog returned when opening a workspace. */
export function contextText(context: WorkspaceContext, guidance: InstructionDelta): string {
  const location = context.execution === "local" ? "Local" : "Remote";
  const lines = [`Workspace: ${context.workspace_id}`, `Connection: ${context.connection_id}`, `${location} root: ${context.root}`];
  if (context.git) {
    lines.push(`Git root: ${context.git.root ?? "none"}; branch: ${context.git.branch ?? "detached/unborn"}`, "Current Git status:");
    if (context.git.status) lines.push(context.git.status.replace(/\n$/, ""));
    else if (!context.git.omitted) lines.push("clean");
    if (context.git.omitted) {
      const noun = context.git.omitted === 1 ? "entry" : "entries";
      lines.push(`${context.git.omitted} Git status ${noun} omitted. Run git status --short -- . with bash in this workspace for the full list.`);
    }
  }
  if (context.project_files.length) {
    const relativeFiles = context.project_files.map((file) => posix.relative(context.root, file) || file);
    lines.push(`Project entry files: ${relativeFiles.join(", ")}`);
  }
  if (guidance.updated.length || guidance.removed.length) lines.push(...instructionSections(guidance));
  else lines.push(context.instructions.length ? "Applicable root instructions were already shown." : "No AGENTS.md instructions apply to this root.");
  appendCatalog(lines, "Skills", context.skills, context.warnings);
  return lines.join("\n");
}

/** Render personal rules and personal skill catalog updates (emitted once per session or on change). */
export function profileText(snapshot: ProfileSnapshot): string {
  const lines: string[] = [];
  for (const rule of snapshot.rulesDelta.updated) {
    lines.push(`Personal instructions: ${rule.path}\n${rule.content}`);
  }
  for (const path of snapshot.rulesDelta.removed) {
    lines.push(`Personal instructions removed: ${path}`);
  }
  if (snapshot.catalogChanged) {
    const catalog = snapshot.skills.length ? [] : ["Personal skills: none."];
    appendCatalog(catalog, "Personal skills", snapshot.skills, snapshot.warnings);
    lines.push(catalog.join("\n"));
  }
  return lines.join("\n\n");
}

function appendCatalog(lines: string[], heading: string, skills: SkillSummary[], warnings: string[]): void {
  if (skills.length) {
    if (lines.length) lines.push("");
    lines.push(`${heading}:`);
    for (const skill of skills) lines.push(`- ${skill.callName}: ${skill.description}`);
  }
  for (const warning of warnings) lines.push(`Warning: ${warning}`);
}

function instructionSections(guidance: InstructionDelta): string[] {
  return [...guidance.updated.map(instructionText), ...guidance.removed.map(rule =>
    `Project instructions removed: ${rule.path}\nScope: ${rule.scope}`)];
}

/** Preserve the command or error block; present its applicable guidance separately. */
export function guidanceText(guidance: InstructionDelta): string {
  const parts = instructionSections(guidance);
  return parts.join("\n\n");
}

/** Keep relative resource references anchored to the selected skill's directory. */
export function skillText(skill: SkillRead): string {
  const location = skill.execution === "local" ? "Local" : skill.execution === "host" ? "Host" : "Remote";
  const scope = skill.workspace_id ? `Workspace: ${skill.workspace_id}` : "Scope: personal";
  const lines = [`Skill: ${skill.name}`, scope,
    `${location} source: ${skill.path}`, `${location} skill directory: ${skill.directory}`];
  if (skill.workspace_id) {
    lines.push(`Resolve references and scripts against this ${skill.execution} directory. Read resources with skill_read; run scripts with bash in this workspace.`);
  } else if (skill.execution === "local") {
    lines.push('Resolve references and scripts against this local directory. Read resources with skill_read; run scripts with bash on target "local".');
  } else {
    lines.push("This personal skill resides on the MCP host. Read text resources with skill_read.");
  }
  lines.push("", skill.content);
  if (skill.resources.length) lines.push(`\nBundled resources: ${skill.resources.join(", ")}`);
  for (const warning of skill.warnings) lines.push(`Warning: ${warning}`);
  return lines.join("\n");
}
