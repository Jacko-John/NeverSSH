/** Validate the worker's context, skill catalogs, and resource paths. */
import { posix } from "node:path";
import { z } from "zod";
import { cleanString } from "../config";
import { MAX_KNOWN_RULES } from "./rules";

export const absolutePath = cleanString.max(4096).refine((value) => posix.isAbsolute(value), "Expected an absolute remote path");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const warnings = z.array(z.string().max(8192)).max(2048);
const skillFiles = z.array(z.strictObject({ path: absolutePath, scope: absolutePath, content: z.string().max(65536) })).max(128);
export const remoteContextSchema = z.strictObject({
  root: absolutePath,
  read_condition: digest.optional(),
  paths: z.array(absolutePath).min(1).max(64),
  rule_scope_leaves: z.array(absolutePath).min(1).max(256),
  instructions: z.array(z.strictObject({ path: absolutePath, scope: absolutePath, sha256: digest, content: z.string().max(131072).optional() })).max(MAX_KNOWN_RULES),
  skill_files: skillFiles,
  project_files: z.array(absolutePath).max(8192),
  git: z.strictObject({ root: absolutePath.nullable(), branch: z.string().nullable(), status: z.string().max(65536), omitted: z.number().int().nonnegative() }).nullable(),
  warnings,
});
export const remoteSkillSchema = z.strictObject({
  path: absolutePath, directory: absolutePath, content: z.string().max(131072), sha256: digest,
  resources: z.array(cleanString.max(4096)).max(128), warnings,
});
export const localProfileSchema = z.strictObject({
  instructions: z.string().max(131072).nullable(), skill_files: skillFiles, warnings,
});
export type RemoteContext = z.infer<typeof remoteContextSchema>;

/** Compare remote POSIX ancestry without claiming an operating-system sandbox. */
export function within(root: string, path: string): boolean {
  const relative = posix.relative(root, path);
  return relative !== ".." && !relative.startsWith("../") && !posix.isAbsolute(relative);
}
