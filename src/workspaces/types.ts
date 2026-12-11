/** Domain results for project guidance, personal profiles, and explicitly selected skills. */
import type { RemoteResult } from "../ssh/request-channel";

export type Instruction = { path: string; scope: string; sha256: string; content: string };
export type SkillSummary = {
  name: string; callName: string; description: string; path: string; directory: string; scope: string;
};
export type GitSummary = { root: string | null; branch: string | null; status: string; omitted: number };
export type WorkspaceContext = {
  execution: "local" | "remote";
  workspace_id: string;
  connection_id: string;
  root: string;
  paths: string[];
  rule_scopes: string[];
  instructions: Instruction[];
  skills: SkillSummary[];
  project_files: string[];
  git: GitSummary | null;
  warnings: string[];
};
export type InstructionDelta = {
  updated: Instruction[];
  removed: Pick<Instruction, "path" | "scope">[];
};
export type InstructionReview = InstructionDelta & { changed: boolean };
export type ProfileRule = { path: string; sha256: string; content: string };
export type ProfileRuleDelta = {
  updated: ProfileRule[];
  removed: string[];
  changed: boolean;
};
export type ProfileSnapshot = {
  rulesDelta: ProfileRuleDelta;
  catalogChanged: boolean;
  skills: SkillSummary[];
  warnings: string[];
};
export type WorkspaceRead = {
  args: { requestedPath: string; startLine?: number | undefined; lineCount?: number | undefined };
  observe: () => number;
};
export type PreparedScope = {
  connectionId: string; path: string; context?: WorkspaceContext; file?: { value: RemoteResult; observation: number };
};
export type SkillRead = {
  workspace_id?: string; name: string;
  path: string; directory: string; execution: "local" | "remote" | "host"; content: string; sha256: string;
  resources: string[]; warnings: string[];
};
