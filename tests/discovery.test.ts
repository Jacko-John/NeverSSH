/** Verify local SSH inventory parsing without connections, credentials, or network scanning. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configSchema } from "../src/config";
import { configuredHosts, Discovery } from "../src/ssh/discovery";

let root: string;
beforeAll(async () => { root = await mkdtemp("/tmp/neverssh-discovery-test-"); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

test("discovers quoted aliases and Include globs without inventing wildcard hosts", async () => {
  const includes = join(root, "includes");
  await mkdir(includes);
  const config = join(root, "ssh_config");
  await writeFile(config, `Host = "dev-one" dev-two !excluded *.wildcard\nInclude "${includes}/*.conf"\nInclude %h/generated.conf\n`);
  await writeFile(join(includes, "a.conf"), `Host dev-three # comment\nInclude "${config}"\n`);
  await writeFile(join(includes, "b.conf"), "Host prod-one\nHost *\n");
  expect(await configuredHosts(configSchema.parse({ sshConfig: config }))).toEqual(["dev-one", "dev-three", "dev-two", "prod-one"]);
});

test("returns all candidates in one call and reads current configuration on each call", async () => {
  const config = join(root, "all-hosts.conf");
  const hosts = Array.from({ length: 75 }, (_, index) => `server-${String(index).padStart(3, "0")}`);
  await writeFile(config, `Host ${hosts.join(" ")}\n`);
  const discovery = new Discovery(configSchema.parse({ sshConfig: config }));
  expect(await discovery.discover()).toEqual({ servers: hosts.map((host) => ({ host })) });

  await writeFile(config, "");
  expect(await discovery.discover()).toEqual({ servers: [] });
});

test("adding an adapter keeps the SSH inventory and local, with separate access rules for each address", async () => {
  const sshConfig = join(root, "mixed.conf");
  await writeFile(sshConfig, "Host GPU dev-server\n  HostName example.invalid\n");
  const config = { sshConfig, local: true, targets: { gpu: { type: "process", command: "missing-adapter" } } };
  const discover = async (rules: object) => {
    const discovery = new Discovery(configSchema.parse({ ...config, ...rules }));
    return (await discovery.discover()).servers.map(entry => entry.host).sort();
  };
  expect(await discover({})).toEqual(["GPU", "dev-server", "local", "process/gpu"]);
  expect(await discover({ allow: ["gpu"] })).toEqual(["GPU"]);
  expect(await discover({ allow: ["process/*"] })).toEqual(["process/gpu"]);
  expect(await discover({ deny: ["process/gpu"] })).toEqual(["GPU", "dev-server", "local"]);
  expect(await discover({ deny: ["GPU"] })).toEqual(["dev-server", "local", "process/gpu"]);
});

test("independent providers can advertise the same ID and a failed provider leaves both visible", async () => {
  const sshConfig = join(root, "multiple-adapters.conf");
  await writeFile(sshConfig, "Host gpu\n");
  const provider = {
    type: "process", discover: true, command: "/bin/echo", args: ['{"hosts":[{"id":"gpu"}]}'],
  };
  const discovery = new Discovery(configSchema.parse({
    sshConfig,
    targets: { first: provider, broken: { ...provider, command: "/bin/false" }, second: provider },
  }));
  const result = await discovery.discover();
  expect(result.servers.map(server => server.host)).toEqual(["first/gpu", "gpu", "second/gpu"]);
  expect(result.warnings).toEqual([expect.stringContaining("broken")]);
  for (const deny of [["first/*"], ["process/first/*"], ["process/*"]]) {
    const restricted = new Discovery(configSchema.parse({ sshConfig, targets: { first: provider }, deny }));
    expect((await restricted.discover()).servers).toEqual([{ host: "gpu" }]);
  }
});

test("expands literal, character-class, recursive, dotfile, and symlinked Include targets while skipping missing ones", async () => {
  const tree = join(root, "glob-tree");
  await mkdir(join(tree, "nested", "sub"), { recursive: true });
  await writeFile(join(tree, "exact.conf"), "Host exact-host\n");
  await writeFile(join(tree, "host-1.conf"), "Host class-one\n");
  await writeFile(join(tree, "host-a.conf"), "Host class-alpha\n");
  await writeFile(join(tree, ".hidden.conf"), "Host dot-host\n");
  await writeFile(join(tree, "nested", "sub", "deep.conf"), "Host deep-host\n");
  await writeFile(join(tree, "real.conf"), "Host link-host\n");
  await symlink(join(tree, "real.conf"), join(tree, "linked.conf"));
  const config = join(tree, "ssh_config");
  await writeFile(config, [
    `Include "${join(tree, "exact.conf")}"`,
    `Include "${join(tree, "host-[0-9].conf")}"`,
    `Include "${join(tree, ".*.conf")}"`,
    `Include "${join(tree, "nested", "**", "*.conf")}"`,
    `Include "${join(tree, "linked.conf")}"`,
    `Include "${join(tree, "does-not-exist", "*.conf")}"`,
  ].join("\n") + "\n");
  expect(await configuredHosts(configSchema.parse({ sshConfig: config }))).toEqual([
    "class-one", "deep-host", "dot-host", "exact-host", "link-host",
  ]);
});
