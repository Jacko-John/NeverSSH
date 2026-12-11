/** Exercise overlapping personal-rule inspections and the MCP host's filesystem budgets. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Stats } from "node:fs";
import { appendFile, mkdir, mkdtemp, open, realpath, rm, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { configSchema } from "../src/config";
import { boundedEntries } from "../src/workspaces/directory";
import { PersonalProfile } from "../src/workspaces/profile";
import { profileText } from "../src/workspaces/text";

let root: string;
let rule: string;
let profile: PersonalProfile;
let methods: { close(this: FileHandle): Promise<void>; stat(this: FileHandle): Promise<Stats> };

beforeEach(async () => {
  root = await realpath(await mkdtemp("/tmp/neverssh-profile-test-"));
  rule = join(root, "AGENTS.md");
  const handle = await open(rule, "w");
  methods = Object.getPrototypeOf(handle);
  await handle.close();
  profile = new PersonalProfile(configSchema.parse({ profile: {
    rules: [rule], skills: [join(root, "skills")],
  } }));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("a late profile inspection cannot replace rules or skills already shown by a newer call", async () => {
  const directory = join(root, "skills", "review");
  await mkdir(directory, { recursive: true });
  async function writeVersion(version: string) {
    await writeFile(rule, version + " rule.\n");
    await writeFile(join(directory, "SKILL.md"), `---\nname: review\ndescription: ${version} checklist.\n---\n`);
  }
  await writeVersion("First");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const close = methods.close;
  let closed = 0;
  // Hold the older inspection after it has read both files, without holding either FD open.
  const hook = spyOn(methods, "close").mockImplementation(async function (this: FileHandle) {
    await close.call(this);
    if (++closed === 2) { entered.resolve(); await release.promise; }
  });
  const older = profile.refresh();
  try {
    await entered.promise;
    await writeVersion("Second");
    await profile.refresh();
    const shown = profile.deliver("pending", profileText);
    expect(shown).toContain("Second rule.");
    expect(shown).toContain("Second checklist.");
    release.resolve();
    await older;
    expect(profile.deliver("pending", profileText)).toBeUndefined();
    expect(profile.deliver("reread", profileText)).toBe(shown);
  } finally {
    release.resolve();
    hook.mockRestore();
    await older;
  }
});

test("a growing rule is read to EOF and an over-budget append fails before delivery", async () => {
  await writeFile(rule, "Original.\n");
  const stat = methods.stat;
  let suffix = "Appended while reading.\n";
  const hook = spyOn(methods, "stat").mockImplementation(async function (this: FileHandle) {
    const before = await stat.call(this);
    await appendFile(rule, suffix);
    return before;
  });
  try {
    await profile.refresh();
    expect(profile.deliver("pending", profileText)).toContain("Original.\n" + suffix);
    suffix = "x".repeat(65536);
    await expect(profile.refresh()).rejects.toThrow("byte budget");
  } finally { hook.mockRestore(); }
});

test("directory discovery preserves names and reports truncation only when another entry exists", async () => {
  const directory = join(root, "entries");
  await mkdir(directory);
  const names = [".hidden", "two\nlines", "清单"];
  for (const name of names) await writeFile(join(directory, name), "");
  const warnings: string[] = [];
  expect(boundedEntries(directory, warnings, names.length)).toEqual(names.toSorted());
  expect(warnings).toEqual([]);
  const limited = boundedEntries(directory, warnings, 2);
  expect(limited).toHaveLength(2);
  expect(limited.every(name => names.includes(name))).toBe(true);
  expect(warnings).toEqual([expect.stringContaining("truncated after 2 entries")]);
  warnings.length = 0;
  expect(boundedEntries(directory, warnings, 0)).toEqual([]);
  expect(boundedEntries(directory, warnings, -1)).toEqual([]);
  expect(boundedEntries(join(root, "missing"), warnings, 10)).toEqual([]);
  expect(warnings).toEqual([]);
  expect(boundedEntries(join(directory, ".hidden"), warnings, 10)).toEqual([]);
  expect(warnings).toEqual([expect.stringContaining("Cannot scan")]);
});
