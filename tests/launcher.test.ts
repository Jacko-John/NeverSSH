/** Verify cached startup, runtime selection (Node >= 22 / Bun), and atomic background refresh. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const LAUNCHER = fileURLToPath(new URL("../bin/neverssh", import.meta.url));
const LEGACY_TAG = "v0.10.0";
const OLD_TAG = "v1.0.0";
const NEW_TAG = "v1.0.1";
const nativeNode = Bun.which("node");
const nodeMajor = nativeNode ? parseInt(Bun.spawnSync([nativeNode, "-v"]).stdout.toString().slice(1), 10) : 0;
let root: string;
const pending: Promise<void>[] = [];
const gates: string[] = [];

beforeAll(async () => { root = await mkdtemp("/tmp/neverssh-launcher-test-"); });
afterAll(async () => {
  // Release even a failed test's network gate, then wait for every refresh before deleting files.
  await Promise.all(gates.map((gate) => writeFile(gate, "ready")));
  await Promise.allSettled(pending);
  await rm(root, { recursive: true, force: true });
});

/** Collect one normal launcher stream without waiting for its detached refresh. */
async function output(stream: Readable): Promise<string> {
  stream.setEncoding("utf8");
  let value = "";
  for await (const chunk of stream) value += chunk;
  return value;
}

/** Supply deterministic release responses and track background lifetimes through an inherited fd. */
async function fixture(options: { nodeVersion?: string | null; withBun?: boolean; readOnlyCache?: boolean } = {}) {
  const { nodeVersion = "v22.14.0", withBun = true, readOnlyCache = false } = options;
  const directory = await mkdtemp(join(root, "case-"));
  const bin = join(directory, "bin");
  const cacheRoot = join(directory, "cache");
  const cache = join(cacheRoot, "neverssh");
  await mkdir(bin);
  await mkdir(cache, { recursive: true });
  const scripts: Record<string, string> = {
    curl: `#!/bin/sh
if [ "$LAUNCHER_TEST_MODE" = "record-proxy" ]; then
  printf '%s %s\\n' "$https_proxy" "$no_proxy" >> "$HOME/proxy-log"
fi
request=download
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -fsSLI) request=head ;;
    -o) shift; out="$1" ;;
    https://*) url="$1" ;;
  esac
  shift
done
if [ "$request" = head ]; then
  if [ -n "$LAUNCHER_TEST_GATE" ]; then
    while [ ! -f "$LAUNCHER_TEST_GATE" ]; do sleep 0.02; done
  fi
  if [ "$LAUNCHER_TEST_MODE" = offline ]; then exit 7; fi
  printf 'https://github.com/Jacko-John/NeverSSH/releases/tag/%s' "$LAUNCHER_TEST_TAG"
  exit 0
fi
[ "$url" = "https://github.com/Jacko-John/NeverSSH/releases/download/$LAUNCHER_TEST_TAG/neverssh.js" ] || exit 22
if [ -n "$out" ]; then exec > "$out"; fi
case "$LAUNCHER_TEST_MODE" in
  fail-download) printf 'partial bundle'; exit 22 ;;
  interrupt-download) printf 'partial bundle'; kill -TERM "$PPID"; exit 143 ;;
esac
printf 'bundle for %s\n' "$LAUNCHER_TEST_TAG"
`,
    mv: `#!/bin/sh
for argument do destination="$argument"; done
if [ "$LAUNCHER_TEST_MODE" = interrupt-publish ] && [ "$destination" = "$LAUNCHER_TEST_CACHE/latest" ]; then
  kill -TERM "$PPID"
  exit 143
fi
exec /bin/mv "$@"
`,
  };
  // Fail staging even when the tests run as root, which can write past directory mode bits.
  if (readOnlyCache) scripts.mktemp = "#!/bin/sh\nexit 1\n";
  if (nodeVersion !== null) {
    scripts.node = `#!/bin/sh
if [ "$#" -eq 1 ] && [ "$1" = "-v" ]; then
  printf '%s\n' '${nodeVersion}'
  exit 0
fi
printf '%s\n' "$@"
`;
  }
  if (withBun) {
    scripts.bun = `#!/bin/sh
printf 'bun:%s\n' "$@"
`;
  }
  for (const [name, source] of Object.entries(scripts)) {
    const path = join(bin, name);
    await writeFile(path, source);
    await chmod(path, 0o700);
  }
  // Strip directories containing real node/bun when testing fallback or missing-runtime paths.
  const basePath = (process.env.PATH ?? "").split(delimiter).filter((dir) =>
    dir && (nodeVersion !== null || !existsSync(join(dir, "node"))) && (withBun || !existsSync(join(dir, "bun")))).join(delimiter);

  return {
    bin, cache,
    /** Seed the complete release that a previous successful startup left behind. */
    async seed(tag = OLD_TAG, filename = tag === LEGACY_TAG ? "neverssh.js" : "neverssh.mjs") {
      await mkdir(join(cache, tag));
      await writeFile(join(cache, tag, filename), "previous bundle\n");
      await writeFile(join(cache, "latest"), `${tag}\n`);
    },
    /** Block mocked resolution until the test has observed a successful cached startup. */
    gate() {
      const path = join(directory, `gate-${gates.length}`);
      gates.push(path);
      return path;
    },
    /** Separate the foreground result from fd 3's EOF after all refresh descendants exit. */
    launch(mode = "success", tag = NEW_TAG, gate = "", args = ["--version"], env: NodeJS.ProcessEnv = {}) {
      const child = spawn(LAUNCHER, args, {
        env: {
          ...process.env, ...env, HOME: directory, BUN_INSTALL: directory,
          PATH: `${bin}:${basePath}`, XDG_CACHE_HOME: cacheRoot,
          LAUNCHER_TEST_MODE: mode, LAUNCHER_TEST_TAG: tag,
          LAUNCHER_TEST_CACHE: cache, LAUNCHER_TEST_GATE: gate,
        },
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      const inherited = child.stdio[3] as Readable;
      const done = new Promise<void>((resolve, reject) => {
        inherited.once("end", () => { inherited.destroy(); resolve(); });
        inherited.once("error", reject);
        inherited.resume();
      });
      pending.push(done);
      const exited = new Promise<number>((resolve, reject) => {
        child.once("exit", (code) => resolve(code ?? 1));
        child.once("error", reject);
      });
      const result = Promise.all([exited, output(child.stdout!), output(child.stderr!)]).then(
        ([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }),
      );
      return { result, done };
    },
    /** Cache publication must leave no temporary bundle or pointer files behind. */
    async temporaryFiles() {
      return (await readdir(cache, { recursive: true })).filter((path) =>
        /(?:^|\/)(?:latest|package\.json)\.|neverssh\.m?js\./.test(path));
    },
  };
}

/** Wait for both ordinary startup and any refresh before checking a settled cache. */
async function drain(launch: ReturnType<Awaited<ReturnType<typeof fixture>>["launch"]>) {
  const result = await launch.result;
  await launch.done;
  return result;
}

test("both release checks and downloads inherit desktop settings or explicit overrides", async () => {
  for (const explicit of [false, true]) {
    const setup = await fixture();
    await writeFile(join(setup.bin, "scutil"), `#!/bin/sh
cat <<'EOF'
  HTTPSEnable : 1
  HTTPSProxy : 127.0.0.1
  HTTPSPort : 8118
  ExceptionsList : <array> {
    0 : *.lab
  }
EOF
`, { mode: 0o700 });
    const result = await drain(setup.launch("record-proxy", NEW_TAG, "", ["--version"], {
      http_proxy: "", HTTP_PROXY: "", https_proxy: "", all_proxy: "", ALL_PROXY: "",
      HTTPS_PROXY: explicit ? "http://127.0.0.1:8888" : "", NO_PROXY: "example.org", no_proxy: "",
    }));
    expect(result.exitCode, result.stderr).toBe(0);
    const url = explicit ? "http://127.0.0.1:8888" : "http://127.0.0.1:8118";
    expect(await readFile(join(setup.bin, "..", "proxy-log"), "utf8")).toBe(
      (url + " example.org,.lab\n").repeat(2),
    );
  }
});

test("a cached 0.x release starts with Bun before refresh and the next 1.x launch prefers Node", async () => {
  const setup = await fixture();
  await setup.seed(LEGACY_TAG);
  const gate = setup.gate();
  const launch = setup.launch("success", NEW_TAG, gate, ["doctor", "host with spaces"]);
  const result = await launch.result;
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`bun:${join(setup.cache, LEGACY_TAG, "neverssh.js")}\nbun:doctor\nbun:host with spaces\n`);
  expect(await readFile(join(setup.cache, "latest"), "utf8")).toBe(`${LEGACY_TAG}\n`);

  await writeFile(gate, "ready");
  await launch.done;
  const bundle = join(setup.cache, NEW_TAG, "neverssh.mjs");
  expect(await readFile(bundle, "utf8")).toBe(`bundle for ${NEW_TAG}\n`);
  expect((await stat(bundle)).mode & 0o777).toBe(0o600);
  expect(await readFile(join(setup.cache, "latest"), "utf8")).toBe(`${NEW_TAG}\n`);
  expect((await drain(setup.launch("offline"))).stdout).toBe(`${bundle}\n--version\n`);
  expect(existsSync(join(setup.cache, "package.json"))).toBe(false);
  expect(await setup.temporaryFiles()).toEqual([]);
});

test("a failed background download never publishes or executes its partial bytes", async () => {
  const setup = await fixture();
  await setup.seed();
  const result = await drain(setup.launch("fail-download"));
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`${join(setup.cache, OLD_TAG, "neverssh.mjs")}\n--version\n`);
  expect(result.stderr).toBe("");
  expect(await readFile(join(setup.cache, "latest"), "utf8")).toBe(`${OLD_TAG}\n`);
  expect(await Bun.file(join(setup.cache, NEW_TAG, "neverssh.mjs")).exists()).toBe(false);
  expect((await drain(setup.launch("offline"))).stdout).toBe(result.stdout);
  expect(await setup.temporaryFiles()).toEqual([]);
});

test("an unusable recorded tag falls back to another complete cached bundle", async () => {
  const setup = await fixture();
  await setup.seed();
  await writeFile(join(setup.cache, "latest"), `${NEW_TAG}\n`);
  const result = await drain(setup.launch("offline"));
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`${join(setup.cache, OLD_TAG, "neverssh.mjs")}\n--version\n`);
});

test("a cold start downloads and records a usable release", async () => {
  const setup = await fixture();
  const result = await drain(setup.launch());
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`${join(setup.cache, NEW_TAG, "neverssh.mjs")}\n--version\n`);
  expect(existsSync(join(setup.cache, NEW_TAG, "neverssh.js"))).toBe(false);
  expect(existsSync(join(setup.cache, "package.json"))).toBe(false);
  expect(await readFile(join(setup.cache, "latest"), "utf8")).toBe(`${NEW_TAG}\n`);
  expect(await setup.temporaryFiles()).toEqual([]);
});

test("concurrent offline launches migrate a previous 1.x .js cache even without its latest pointer", async () => {
  const setup = await fixture({ withBun: false });
  await setup.seed(OLD_TAG, "neverssh.js");
  await rm(join(setup.cache, "latest"));
  const marker = join(setup.cache, "package.json");
  const existingMetadata = '{"type":"commonjs","name":"preexisting"}\n';
  await writeFile(marker, existingMetadata);

  const results = await Promise.all(Array.from({ length: 3 }, () => drain(setup.launch("offline"))));
  const bundle = join(setup.cache, OLD_TAG, "neverssh.mjs");
  for (const result of results) {
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${bundle}\n--version\n`);
  }
  expect(await readFile(bundle, "utf8")).toBe("previous bundle\n");
  expect(await readFile(marker, "utf8")).toBe(existingMetadata);
  expect(await setup.temporaryFiles()).toEqual([]);
});

test("a prewarmed .mjs starts offline without a cache package.json or a latest pointer", async () => {
  const setup = await fixture({ withBun: false, readOnlyCache: true });
  await setup.seed(NEW_TAG);
  await rm(join(setup.cache, "latest"));
  const result = await drain(setup.launch("offline"));
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`${join(setup.cache, NEW_TAG, "neverssh.mjs")}\n--version\n`);
  expect(existsSync(join(setup.cache, "package.json"))).toBe(false);
  expect(existsSync(join(setup.cache, "latest"))).toBe(false);
});

test("an old-name 1.x bundle remains runnable when the cache cannot be migrated", async () => {
  for (const withBun of [false, true]) {
    const setup = await fixture({ withBun, readOnlyCache: true });
    await setup.seed(OLD_TAG, "neverssh.js");
    const result = await drain(setup.launch("offline"));
    const oldFile = join(setup.cache, OLD_TAG, "neverssh.js");
    expect(result.exitCode).toBe(0);
    if (withBun) expect(result.stdout).toBe(`bun:${oldFile}\nbun:--version\n`);
    else expect(result.stdout).toEndWith(`\n${oldFile}\n--version\n`);
    expect(existsSync(join(setup.cache, OLD_TAG, "neverssh.mjs"))).toBe(false);
    expect(existsSync(join(setup.cache, "package.json"))).toBe(false);
  }
});

test.skipIf(!(nodeMajor >= 22))("Node loads a read-only 1.x .js entry as ESM inside a CommonJS package", async () => {
  const setup = await fixture({ nodeVersion: null, withBun: false, readOnlyCache: true });
  await symlink(nativeNode!, join(setup.bin, "node"));
  await setup.seed(OLD_TAG, "neverssh.js");
  const directory = join(setup.cache, OLD_TAG);
  await writeFile(join(setup.cache, "..", "package.json"), '{"type":"commonjs"}\n');
  await writeFile(join(directory, "message.js"), 'module.exports = "offline";\n');
  await writeFile(join(directory, "neverssh.js"),
    'import message from "./message.js";\nconsole.log(message, ...process.argv.slice(2));\n');
  const result = await drain(setup.launch("offline"));
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toBe("offline --version\n");
  expect(existsSync(join(setup.cache, "package.json"))).toBe(false);
});

test("a cold 0.x download keeps its .js filename and runs with Bun", async () => {
  const setup = await fixture();
  const result = await drain(setup.launch("success", LEGACY_TAG));
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`bun:${join(setup.cache, LEGACY_TAG, "neverssh.js")}\nbun:--version\n`);
  expect(existsSync(join(setup.cache, LEGACY_TAG, "neverssh.mjs"))).toBe(false);
  expect(existsSync(join(setup.cache, "package.json"))).toBe(false);
});

test("a failed cold download leaves no cached pointer or partial bundle", async () => {
  const setup = await fixture();
  const result = await drain(setup.launch("fail-download"));
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(await Bun.file(join(setup.cache, "latest")).exists()).toBe(false);
  expect(await Bun.file(join(setup.cache, NEW_TAG, "neverssh.mjs")).exists()).toBe(false);
  expect(await setup.temporaryFiles()).toEqual([]);
});

test("an offline cold start reports that no release is cached", async () => {
  const setup = await fixture();
  const result = await drain(setup.launch("offline"));
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("no release is cached");
});

test("interrupting background download preserves the usable cache and removes partial bytes", async () => {
  const setup = await fixture();
  await setup.seed();
  const result = await drain(setup.launch("interrupt-download"));
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`${join(setup.cache, OLD_TAG, "neverssh.mjs")}\n--version\n`);
  expect(await readFile(join(setup.cache, "latest"), "utf8")).toBe(`${OLD_TAG}\n`);
  expect(await Bun.file(join(setup.cache, NEW_TAG, "neverssh.mjs")).exists()).toBe(false);
  expect(await setup.temporaryFiles()).toEqual([]);
});

test("interrupting background pointer publication preserves its old value and clears staging", async () => {
  const setup = await fixture();
  await setup.seed();
  const result = await drain(setup.launch("interrupt-publish"));
  expect(result.exitCode).toBe(0);
  expect(await readFile(join(setup.cache, "latest"), "utf8")).toBe(`${OLD_TAG}\n`);
  expect(await readFile(join(setup.cache, NEW_TAG, "neverssh.mjs"), "utf8")).toBe(`bundle for ${NEW_TAG}\n`);
  expect(await setup.temporaryFiles()).toEqual([]);
});

test("concurrent refreshes publish whole bundles and pointers without staging leftovers", async () => {
  const setup = await fixture();
  await setup.seed();
  const gate = setup.gate();
  const tags = Array.from({ length: 8 }, (_, index) => index % 2 ? NEW_TAG : "v1.0.2");
  const launches = tags.map((tag) => setup.launch("success", tag, gate));
  const results = await Promise.all(launches.map((launch) => launch.result));
  for (const result of results) {
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(`${join(setup.cache, OLD_TAG, "neverssh.mjs")}\n--version\n`);
  }
  await writeFile(gate, "ready");
  await Promise.all(launches.map((launch) => launch.done));
  const latest = await readFile(join(setup.cache, "latest"), "utf8");
  expect([`${NEW_TAG}\n`, "v1.0.2\n"]).toContain(latest);
  expect(await readFile(join(setup.cache, latest.trim(), "neverssh.mjs"), "utf8")).toBe(`bundle for ${latest}`);
  expect(existsSync(join(setup.cache, "package.json"))).toBe(false);
  expect(await setup.temporaryFiles()).toEqual([]);
});

test("launcher falls back to Bun when Node.js is older than 22 and errors clearly when neither is available", async () => {
  const fallback = await fixture({ nodeVersion: "v20.18.0", withBun: true });
  await fallback.seed();
  const bunResult = await drain(fallback.launch("offline"));
  expect(bunResult.exitCode).toBe(0);
  expect(bunResult.stdout).toBe(`bun:${join(fallback.cache, OLD_TAG, "neverssh.mjs")}\nbun:--version\n`);

  const missing = await fixture({ nodeVersion: "v20.18.0", withBun: false });
  const failure = await drain(missing.launch("offline"));
  expect(failure.exitCode).toBe(1);
  expect(failure.stderr).toContain("requires Node.js >= 22 or Bun >= 1.3");
});

test("a Node-only launcher starts a compatible cached release offline when the pointer names 0.x", async () => {
  const setup = await fixture({ withBun: false });
  await setup.seed(OLD_TAG);
  await setup.seed(LEGACY_TAG);
  const result = await drain(setup.launch("offline"));
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`${join(setup.cache, OLD_TAG, "neverssh.mjs")}\n--version\n`);
});

test("a Node-only launcher explains an unusable 0.x cache and upgrades on the first online start", async () => {
  const setup = await fixture({ withBun: false });
  await setup.seed(LEGACY_TAG);
  const offline = await drain(setup.launch("offline"));
  expect(offline.exitCode).toBe(1);
  expect(offline.stderr).toContain("0.x releases require Bun");
  expect(offline.stdout).toBe("");
  const legacy = await drain(setup.launch("success", LEGACY_TAG));
  expect(legacy.exitCode).toBe(1);
  expect(legacy.stderr).toContain(`${LEGACY_TAG} requires Bun`);
  expect(legacy.stdout).toBe("");
  expect(await readFile(join(setup.cache, "latest"), "utf8")).toBe(`${LEGACY_TAG}\n`);

  const upgraded = await drain(setup.launch());
  expect(upgraded.exitCode).toBe(0);
  expect(upgraded.stdout).toBe(`${join(setup.cache, NEW_TAG, "neverssh.mjs")}\n--version\n`);
  expect(await readFile(join(setup.cache, "latest"), "utf8")).toBe(`${NEW_TAG}\n`);
});
