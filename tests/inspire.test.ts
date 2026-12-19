/** CLI opt-in is independent of both OpenSSH and user-provided process targets. */
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const entry = resolve(process.env.NEVERSSH_TEST_ENTRYPOINT ?? "src/index.ts");

test("bundled Inspire is opt-in, supports interpreter overrides and never replaces settings", async () => {
  const root = await mkdtemp("/tmp/neverssh-inspire-cli-");
  const bin = join(root, ".local/bin");
  const config = join(root, "config.json");
  const saved = JSON.stringify({
    sshConfig: "./ssh_config", targets: { fixed: { type: "process", command: "unavailable" } },
  });
  async function doctor(args: string[], ok = true) {
    const child = Bun.spawn([process.execPath, "run", entry, "--config", config, ...args, "doctor"], {
      cwd: root, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: root, PATH: "/usr/bin:/bin", TMPDIR: root },
    });
    const text = await new Response(child.stdout).text();
    const error = await new Response(child.stderr).text();
    expect(await child.exited, error).toBe(ok ? 0 : 1);
    return ok ? JSON.parse(text) : error;
  }
  try {
    await mkdir(bin, { recursive: true });
    await writeFile(config, saved);
    await writeFile(join(root, "ssh_config"), "Host h100\n");
    const original = { servers: [{ host: "h100" }, { host: "process/fixed" }] };
    expect(await doctor([])).toEqual(original);
    const missing = await doctor(["--inspire", "demo"]);
    expect(missing.servers).toEqual(original.servers);
    expect(missing.warnings[0]).toContain("--inspire-python");
    const python = join(root, "test python");
    await writeFile(python, `#!/bin/sh
set -eu
test "$1 $2 $3" = "-E -B -u"
test -e "$4"
echo "$4" > "$HOME/app"
test "$5 $6 $7 $8" = "--account demo --workspace test lab"
test "$NEVERSSH_DISCOVER" = 1
echo '{"hosts":[{"id":"id1","name":"h100"}]}'
`, { mode: 0o700 });
    const args = ["--inspire", "demo", "--inspire-workspace", "test lab"];
    const both = await doctor([...args, "--inspire-python", python]);
    expect(both.servers).toEqual([{ host: "h100" }, { host: "inspire/h100" }, { host: "process/fixed" }]);
    const application = (await readFile(join(root, "app"), "utf8")).trim();
    if (entry.endsWith(".js")) {
      expect(application).toEndWith(".pyz");
      expect(await Bun.file(application).exists()).toBe(false);
    }
    await writeFile(join(bin, "inspire"), "#!/bin/sh\nexit 23\n", { mode: 0o700 });
    await symlink(python, join(bin, "python"));
    expect(await doctor(args)).toEqual(both);
    expect(await doctor([])).toEqual(original);
    expect(await readFile(config, "utf8")).toBe(saved);
    expect(await doctor(["--inspire-python", python], false)).toContain("require --inspire");
    expect(await doctor(["--inspire", "--local"], false)).toContain("requires a value");
    await writeFile(config, saved.replace("fixed", "Inspire"));
    expect(await doctor(args, false)).toContain("conflicts with targets.inspire");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
