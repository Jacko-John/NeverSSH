/** Exercise upload snapshots and SFTP path handling in an isolated real SSH fixture. */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { download, upload } from "../src/files/transfers";
import { SshTransport } from "../src/ssh/transport";
import { SshFixture } from "./fixture";

const fixture = new SshFixture();
let ssh: SshTransport;
let connectionId: string;
let unrestricted: SshTransport;
let unrestrictedId: string;

beforeAll(async () => {
  await fixture.start();
  ssh = new SshTransport(fixture.config);
  connectionId = (await ssh.connect({ host: "fixture" })).connection_id as string;
  unrestricted = new SshTransport({ ...fixture.config, localTransferRoots: [] });
  const connected = (await unrestricted.connect({ host: "fixture" })).connection_id;
  if (typeof connected !== "string") throw new Error("Missing unrestricted fixture connection handle");
  unrestrictedId = connected;
}, 20000);

afterAll(async () => {
  await ssh?.close();
  await unrestricted?.close();
  await fixture.close();
}, 15000);

test("upload supports destination names near the filesystem component limit", async () => {
  const localPath = join(fixture.transfers, "long-name-source");
  const remotePath = join(fixture.workspace, "x".repeat(240));
  await writeFile(localPath, "long name payload");
  const result = await upload(ssh, connectionId, { localPath, remotePath, overwrite: false });
  expect(result.path).toBe(remotePath);
  expect(await readFile(remotePath, "utf8")).toBe("long name payload");
});

test("a multi-chunk upload commits the exact bytes hashed before remote preflight", async () => {
  const localPath = join(fixture.transfers, "multi-chunk-source");
  const remotePath = join(fixture.workspace, "multi-chunk-destination");
  const expected = randomBytes(300 * 1024 + 1);
  await writeFile(localPath, expected);
  const run = ssh.run.bind(ssh);
  const hook = spyOn(ssh, "run").mockImplementation(async (...args) => {
    if (args[1] === "prepare_upload" && args[2]?.path === remotePath) await writeFile(localPath, "changed after staging");
    return run(...args);
  });
  try {
    const result = await upload(ssh, connectionId, { localPath, remotePath, overwrite: false });
    expect(result.sha256).toBe(createHash("sha256").update(expected).digest("hex"));
    expect(await readFile(remotePath)).toEqual(expected);
    expect(await readFile(localPath, "utf8")).toBe("changed after staging");
  } finally { hook.mockRestore(); }
});

test("transfer limits and long-operation timeouts apply independently of MCP file reads", async () => {
  const limit = 2048;
  const seconds = 15;
  const limited = new SshTransport({ ...fixture.config, maxFileBytes: 1024,
    maxTransferBytes: limit, transferTimeoutSeconds: seconds });
  const localPath = join(fixture.transfers, "bounded-upload-source");
  const remotePath = join(fixture.workspace, "bounded-upload-destination");
  const destination = join(fixture.transfers, "bounded-upload-download");
  const data = randomBytes(limit);
  const sha256 = createHash("sha256").update(data).digest("hex");
  try {
    const id = (await limited.connect({ host: "fixture" })).connection_id as string;
    await limited.prepareSftp(id);
    const sftp = spyOn(limited, "sftp");
    const run = spyOn(limited, "run");
    const args = { localPath, remotePath, overwrite: false };
    await writeFile(localPath, data);
    expect((await upload(limited, id, args)).sha256).toBe(sha256);
    await upload(limited, id, { ...args, expectedSha256: sha256 });
    await download(limited, id, { remotePath, localPath: destination, overwrite: false });
    expect(await readFile(destination)).toEqual(data);
    expect(sftp.mock.calls.map(call => call[3])).toEqual(Array(3).fill(seconds * 1000));
    expect(run.mock.calls.filter(call => call[1] === "commit_upload" ||
      (call[1] === "prepare_upload" && call[2]?.checkRevision)).map(call => call[5]))
      .toEqual(Array(3).fill(seconds * 1000));

    sftp.mockClear();
    await writeFile(localPath, Buffer.alloc(limit + 1));
    await expect(upload(limited, id, { ...args, overwrite: true })).rejects.toThrow("maxTransferBytes");
    expect(sftp).not.toHaveBeenCalled();
    expect(await readFile(remotePath)).toEqual(data);
  } finally { await limited.close(); }
}, 20000);

test("upload checks the destination in one request and only sends accepted bytes", async () => {
  const localPath = join(fixture.transfers, "checked-source");
  const remotePath = join(fixture.workspace, "checked-target");
  const missing = join(fixture.workspace, "missing-checked-parent", "target");
  const expectedSha256 = createHash("sha256").update("previous").digest("hex");
  await writeFile(localPath, "replacement");
  await writeFile(remotePath, "previous");
  await ssh.prepareSftp(connectionId);
  const run = spyOn(ssh, "run");
  const sftp = spyOn(ssh, "sftp");
  try {
    const args = { localPath, remotePath, overwrite: false };
    await expect(upload(ssh, connectionId, args)).rejects.toThrow("File exists: set overwrite=true");
    await expect(upload(ssh, connectionId, { ...args, expectedSha256: "0".repeat(64) }))
      .rejects.toThrow("Content conflict: SHA-256 does not match");
    await expect(upload(ssh, connectionId, { ...args, remotePath: missing, expectedSha256 }))
      .rejects.toThrow("Content conflict: expected file does not exist");
    expect(await stat(join(fixture.workspace, "missing-checked-parent")).catch(() => null)).toBeNull();
    expect(sftp).not.toHaveBeenCalled();
    expect(await readFile(remotePath, "utf8")).toBe("previous");
    expect(run.mock.calls.map(call => call[1])).toEqual(Array(3).fill("prepare_upload"));
    run.mockClear();
    await upload(ssh, connectionId, { ...args, expectedSha256 });
    expect(run.mock.calls.map(call => call[1])).toEqual(["prepare_upload", "commit_upload"]);
    expect(sftp).toHaveBeenCalledTimes(1);
    expect(await readFile(remotePath, "utf8")).toBe("replacement");
  } finally {
    run.mockRestore();
    sftp.mockRestore();
  }
});

test("empty transfer roots upload an absolute source outside the fixture allowlist through its symlink", async () => {
  const source = join(fixture.root, "unrestricted-source.bin");
  const alias = join(fixture.root, "unrestricted-source-alias");
  const remotePath = join(fixture.workspace, "unrestricted-upload.bin");
  const payload = Buffer.from([0, 1, 2, 128, 255]);
  await writeFile(source, payload);
  await symlink(source, alias);
  const result = await upload(unrestricted, unrestrictedId, { localPath: alias, remotePath, overwrite: false });
  expect(result.localPath).toBe(source);
  expect(await readFile(remotePath)).toEqual(payload);
  expect((await lstat(alias)).isSymbolicLink()).toBe(true);
});

test("unrestricted uploads still require absolute regular files and respect cancellation", async () => {
  const directory = join(fixture.root, "unrestricted-source-directory");
  const source = join(fixture.root, "cancelled-unrestricted-source");
  const remotePath = join(fixture.workspace, "must-not-upload-unrestricted");
  await mkdir(directory);
  await writeFile(source, "cancelled payload");
  await expect(upload(unrestricted, unrestrictedId, { localPath: "relative-source", remotePath, overwrite: false }))
    .rejects.toThrow("local_path must be absolute");
  await expect(upload(unrestricted, unrestrictedId, { localPath: directory, remotePath, overwrite: false }))
    .rejects.toThrow("regular file");
  const controller = new AbortController();
  controller.abort();
  await expect(upload(unrestricted, unrestrictedId, { localPath: source, remotePath, overwrite: false }, undefined, controller.signal))
    .rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
  expect(await stat(remotePath).catch(() => null)).toBeNull();
});

test("transfers preserve literal quotes, backslashes, and wildcard characters", async () => {
  const localPath = join(fixture.transfers, "quoted-source");
  await writeFile(localPath, "literal filename payload");
  for (const name of ["single'quote", 'double"quote', "back\\slash", "wild*?[1]", "hash#!"]) {
    const remotePath = join(fixture.workspace, name);
    await upload(ssh, connectionId, { localPath, remotePath, overwrite: false });
    expect(await readFile(remotePath, "utf8")).toBe("literal filename payload");
    const destination = join(fixture.transfers, "received-" + name);
    await download(ssh, connectionId, { remotePath, localPath: destination, overwrite: false });
    expect(await readFile(destination, "utf8")).toBe("literal filename payload");
  }
});

test("upload follows an absent final symlink target while preserving the link", async () => {
  const localPath = join(fixture.transfers, "dangling-source");
  const remotePath = join(fixture.workspace, "dangling-link");
  const target = join(fixture.workspace, "new-parent", "target");
  await writeFile(localPath, "dangling target payload");
  await symlink(target, remotePath);
  const result = await upload(ssh, connectionId, { localPath, remotePath, overwrite: false });
  expect(result.path).toBe(target);
  expect(await readFile(target, "utf8")).toBe("dangling target payload");
  expect((await lstat(remotePath)).isSymbolicLink()).toBe(true);
});

test("upload rechecks its local source after preparing SFTP", async () => {
  const parent = join(fixture.transfers, "source-parent");
  const outside = join(fixture.root, "outside-upload");
  await mkdir(parent);
  await mkdir(outside);
  await writeFile(join(parent, "value"), "allowed payload");
  await writeFile(join(outside, "value"), "outside payload");
  const original = ssh.prepareSftp.bind(ssh);
  const hook = spyOn(ssh, "prepareSftp").mockImplementation(async (...args) => {
    await original(...args);
    await rename(parent, parent + "-original");
    await symlink(outside, parent);
  });
  try {
    await expect(upload(ssh, connectionId, {
      localPath: join(parent, "value"), remotePath: join(fixture.workspace, "must-not-upload"), overwrite: false,
    })).rejects.toThrow("outside localTransferRoots");
  } finally { hook.mockRestore(); }
});
