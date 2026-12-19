/** Verify trusted local configuration boundaries before SSH or transfers are possible. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configSchema, hostField, loadConfig, targetAllowed } from "../src/config";
import { sftpOptions, sshOptions } from "../src/ssh/openssh";
import { transferPath } from "../src/files/transfers";

let root: string;
beforeAll(async () => { root = await realpath(await mkdtemp("/tmp/neverssh-config-test-")); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

test("empty configuration inherits SSH access and rejects credentials and legacy target lists", () => {
  const config = configSchema.parse({});
  expect(config.allow).toBeUndefined();
  expect(config.deny).toEqual([]);
  expect(config.local).toBe(false);
  expect(config.profile).toEqual({
    enabled: false, rules: ["~/.neverssh/AGENTS.md"], skills: ["~/.neverssh/skills"],
  });
  expect(config.destructiveHints).toBe(true);
  expect(config.maxTaskOutputBytes).toBe(64 * 1024 * 1024);
  expect(config.maxArchiveBytes).toBe(1024 * 1024 * 1024);
  expect(config.compression).toBe(true);
  expect(config.localTransferRoots).toEqual([]);
  expect(config.maxFileBytes).toBe(4 * 1024 * 1024);
  expect(config.maxTransferBytes).toBe(64 * 1024 * 1024 * 1024);
  expect(config.transferTimeoutSeconds).toBe(3600);
  expect(configSchema.parse({ profile: true }).profile).toEqual({
    enabled: true, rules: ["~/.neverssh/AGENTS.md"], skills: ["~/.neverssh/skills"],
  });
  expect(configSchema.parse({ profile: { rules: ["~/custom.md"] } }).profile).toEqual({
    enabled: true, rules: ["~/custom.md"], skills: ["~/.neverssh/skills"],
  });
  expect(configSchema.parse({ profile: { enabled: false, skills: [] } }).profile).toEqual({
    enabled: false, rules: ["~/.neverssh/AGENTS.md"], skills: [],
  });
  const humanSizes = configSchema.parse({
    maxFileBytes: "8MB", maxTransferBytes: "16 GiB", maxTaskOutputBytes: "512KiB", maxArchiveBytes: "2GB",
  });
  expect(humanSizes.maxFileBytes).toBe(8 * 1024 * 1024);
  expect(humanSizes.maxTransferBytes).toBe(16 * 1024 ** 3);
  expect(humanSizes.maxTaskOutputBytes).toBe(512 * 1024);
  expect(humanSizes.maxArchiveBytes).toBe(2 * 1024 ** 3);
  expect(configSchema.safeParse({ maxFileBytes: 9 * 1024 * 1024 }).success).toBe(false);
  expect(configSchema.safeParse({ maxFileBytes: "9MB" }).success).toBe(false);
  expect(configSchema.safeParse({ maxFileBytes: "0B" }).success).toBe(false);
  expect(configSchema.safeParse({ maxFileBytes: "-1MB" }).success).toBe(false);
  expect(configSchema.safeParse({ maxFileBytes: "invalid" }).success).toBe(false);
  expect(configSchema.safeParse({ maxTransferBytes: 16 * 1024 * 1024 * 1024 }).success).toBe(true);
  expect(configSchema.safeParse({ maxTransferBytes: 0 }).success).toBe(false);
  expect(configSchema.safeParse({ maxTransferBytes: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(false);
  expect(configSchema.safeParse({ transferTimeoutSeconds: 0 }).success).toBe(false);
  expect(configSchema.safeParse({ transferTimeoutSeconds: 86401 }).success).toBe(false);
  expect(configSchema.safeParse({ compression: "yes" }).success).toBe(false);
  expect(configSchema.safeParse({ maxTaskOutputBytes: 0 }).success).toBe(false);
  expect(configSchema.safeParse({ maxArchiveBytes: -1 }).success).toBe(false);
  expect(() => configSchema.parse({ password: "unused" })).toThrow();
  expect(config.targets).toEqual({});
  expect(() => configSchema.parse({ targets: { old: { host: "server" } } })).toThrow();
  for (const host of ["-oProxyCommand=bad", "user@host", "host$(touch bad)", "host\nother"]) expect(hostField.safeParse(host).success).toBe(false);
});

test("SSH compression is opt-out and applies to worker and SFTP transports", () => {
  const enabled = configSchema.parse({});
  const disabled = configSchema.parse({ compression: false });
  const target = { host: "dev" };
  expect(sshOptions(enabled, target, "/tmp/socket", true)).toContain("Compression=yes");
  expect(sshOptions(disabled, target, "/tmp/socket", true)).not.toContain("Compression=yes");
  const supported = new Set<string>();
  expect(sftpOptions(enabled, target, "/tmp/socket", supported)).toContain("Compression=yes");
  expect(sftpOptions(disabled, target, "/tmp/socket", supported)).not.toContain("Compression=yes");
});

test("SSH lookup and clients without configurable session defaults use portable flags", () => {
  const config = configSchema.parse({});
  const target = { host: "dev" };
  const supported = new Set(["controlmaster", "remotecommand"]);
  const lookup = sshOptions(config, target, "none", true);
  const master = sshOptions(config, target, "/tmp/socket", true, supported);
  const worker = sshOptions(config, target, "/tmp/socket", false, supported);
  expect(master).toContain("-N");
  expect(worker).not.toContain("-N");
  const sftp = sftpOptions(config, target, "/tmp/socket", supported);
  for (const args of [lookup, master, worker, sftp]) {
    expect(args.some(arg => /^(SessionType|ForkAfterAuthentication|StdinNull|IgnoreUnknown)=/i.test(arg))).toBe(false);
  }
});

test("local paths are resolved relative to the config file and canonicalized", async () => {
  await mkdir(join(root, "transfers"));
  await writeFile(join(root, "ssh_config"), "Host dev\n  HostName example.invalid\n");
  const filename = join(root, "config.json");
  await writeFile(filename, JSON.stringify({
    sshConfig: "ssh_config", localTransferRoots: ["transfers"],
    local: true,
    profile: { rules: ["~/.neverssh/AGENTS.md", "rules/AGENTS.md"], skills: ["~/.neverssh/skills", "skills"] },
    destructiveHints: false,
  }));
  const config = await loadConfig(filename);
  expect(config.sshConfig).toBe(join(root, "ssh_config"));
  expect(config.localTransferRoots).toEqual([join(root, "transfers")]);
  expect(config.local).toBe(true);
  expect(config.profile.enabled).toBe(true);
  expect(config.profile.rules).toEqual(["~/.neverssh/AGENTS.md", join(root, "rules/AGENTS.md")]);
  expect(config.profile.skills).toEqual(["~/.neverssh/skills", join(root, "skills")]);
  expect(config.destructiveHints).toBe(false);
});

test("optional default config works but explicit missing files and transfer roots fail", async () => {
  const filename = join(root, "invalid.json");
  const defaults = await loadConfig(filename, true);
  expect(defaults.allow).toBeUndefined();
  expect(defaults.localTransferRoots).toEqual([]);
  await expect(loadConfig(filename)).rejects.toThrow();
  await writeFile(filename, JSON.stringify({ localTransferRoots: ["absent"] }));
  await expect(loadConfig(filename)).rejects.toThrow();
});

test("omitted or empty transfer roots allow absolute local paths while retaining path checks", async () => {
  for (const [index, settings] of [{}, { localTransferRoots: [] }].entries()) {
    const config = configSchema.parse(settings);
    const source = join(root, `unrestricted-source-${index}`);
    const alias = join(root, `unrestricted-alias-${index}`);
    await writeFile(source, "local payload");
    await symlink(source, alias);
    expect(await transferPath(config, alias, false)).toBe(source);
    const destination = join(root, `unrestricted-parent-${index}`, "nested/destination");
    expect(await transferPath(config, destination, true)).toBe(destination);
    for (const writing of [false, true]) {
      await expect(transferPath(config, "relative-path", writing)).rejects.toThrow("local_path must be absolute");
    }
    await expect(transferPath(config, root, true)).rejects.toThrow("regular file");
    await expect(transferPath(config, alias, true)).rejects.toThrow("never a symlink");
  }
});

test("download parents may use an alias whose canonical ancestor is inside a transfer root", async () => {
  const allowed = join(root, "canonical-transfer-root");
  const alias = join(root, "allowed-parent-alias");
  const outside = join(root, "outside-parent");
  await mkdir(allowed);
  await mkdir(outside);
  await symlink(allowed, alias);
  await symlink(outside, join(allowed, "outside"));
  const config = configSchema.parse({ localTransferRoots: [allowed] });
  expect(await transferPath(config, join(alias, "nested", "received.bin"), true))
    .toBe(join(allowed, "nested", "received.bin"));
  await expect(transferPath(config, join(alias, "outside", "received.bin"), true)).rejects.toThrow("outside localTransferRoots");
});

test("access rules restrict requested aliases and effective hosts with deny taking precedence", () => {
  const endpoint = { host: "dev.example.com", user: "builder", port: 2222 };
  expect(targetAllowed(configSchema.parse({}), { host: "dev" }, endpoint)).toBe(true);
  expect(targetAllowed(configSchema.parse({ allow: [] }), { host: "dev" }, endpoint)).toBe(false);
  const config = configSchema.parse({ allow: [{ host: "*.example.com", user: "build*", port: 2222 }], deny: ["prod*"] });
  expect(targetAllowed(config, { host: "dev" }, endpoint)).toBe(true);
  expect(targetAllowed(config, { host: "production" }, endpoint)).toBe(false);
  expect(targetAllowed(config, { host: "dev" }, { ...endpoint, user: "root" })).toBe(false);
  expect(targetAllowed(configSchema.parse({ deny: ["dev.example.com"] }), { host: "alias" }, endpoint)).toBe(false);
  expect(targetAllowed(configSchema.parse({ allow: ["dev", "*.example.com"] }), { host: "dev" }, endpoint)).toBe(true);
});
