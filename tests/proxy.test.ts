/** Real OpenSSH uses an isolated local proxy and a pinned loopback SSH fixture. */
import { expect, test } from "bun:test";
import { once } from "node:events";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { gnomeProxies, inspireEnvironment, macProxies, proxySettings, sshProxy } from "../src/system-proxy";
import { resolveSshTarget } from "../src/ssh/openssh";
import { Runtime } from "../src/runtime";
import { SshFixture } from "./fixture";

const mac = macProxies(`<dictionary> {
  ExceptionsList : <array> {
    0 : 10.0.0.0/8
    1 : *.lan
    2 : <local>
  }
  HTTPEnable : 1
  HTTPPort : 8118
  HTTPProxy : localhost
  HTTPSEnable : 1
  HTTPSPort : 8120
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : ::1
}`);

test("desktop proxy selection respects per-scheme overrides, bypass ports, CIDR and loopback", () => {
  const system = proxySettings({}, mac);
  expect(system.ssh).toBe("socks5h://[::1]:1080");
  expect(system.https).toBe("http://127.0.0.1:8120");
  expect(system.http).toBe("http://localhost:8118");
  const env = { HTTPS_PROXY: "http://proxy.invalid:8888", NO_PROXY: "corp.example:22,2001:db8::/32" };
  const settings = proxySettings(env, mac);
  for (const host of ["10.2.3.4", "test.lan", "short", "::1", "127.0.0.2", "corp.example", "2001:db8::4"]) {
    expect(sshProxy(host, 22, settings), host).toBeUndefined();
  }
  expect(sshProxy("corp.example", 2222, settings)).toBe(env.HTTPS_PROXY);
  const scoped: NodeJS.ProcessEnv = {};
  inspireEnvironment(scoped, settings);
  expect(scoped.https_proxy).toBe(env.HTTPS_PROXY);
  expect(scoped.no_proxy).toContain(".lan");
  expect(sshProxy("external.example", 22, proxySettings({ NO_PROXY: "*" }, mac))).toBeUndefined();
  expect(proxySettings({ ALL_PROXY: "socks5://proxy:1080" }, mac).ssh).toBe("socks5://proxy:1080");
});

test("GNOME only uses enabled manual proxy settings", () => {
  const data = `org.gnome.system.proxy mode 'manual'
org.gnome.system.proxy ignore-hosts ['localhost', '192.168.0.0/16']
org.gnome.system.proxy.http host 'proxy.example'
org.gnome.system.proxy.http port 8888`;
  const settings = proxySettings({}, gnomeProxies(data));
  expect(settings.https).toBe("http://proxy.example:8888");
  expect(sshProxy("192.168.3.4", 22, settings)).toBeUndefined();
  expect(gnomeProxies(data.replace("manual", "none"))).toEqual({ bypass: [] });
});

async function proxyRequest(socket: Socket, socks: boolean) {
  const first = (await once(socket, "data"))[0] as Buffer;
  if (!socks) return first.toString().split("\r\n")[0];
  if (first[0] !== 5) throw new Error("Expected SOCKS5");
  socket.write(Buffer.from([5, 0]));
  const request = (await once(socket, "data"))[0] as Buffer;
  if (request[3] !== 3) throw new Error("Expected proxy-side name resolution");
  return request.subarray(5, 5 + request[4]!).toString() + ":" + request.readUInt16BE(request.length - 2);
}

test("OpenSSH tunnels over CONNECT and SOCKS5, keeps explicit routes and fails closed", async () => {
  const fixture = new SshFixture();
  await fixture.start();
  const received: string[] = [];
  let socks = false;
  let refuse = false;
  const proxy = createServer(socket => {
    socket.on("error", () => {});
    void proxyRequest(socket, socks).then(request => {
      received.push(request!);
      if (refuse) { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
      socket.write(socks ? Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]) : "HTTP/1.1 200 OK\r\n\r\n");
      const remote = connect(fixture.port, "127.0.0.1");
      remote.on("error", () => socket.destroy());
      socket.on("close", () => remote.destroy());
      socket.pipe(remote).pipe(socket);
    }).catch(() => socket.destroy());
  });
  try {
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("No proxy port");
    const known = join(fixture.root, "known_hosts");
    await appendFile(known, (await readFile(known, "utf8")).replace("127.0.0.1", "ssh.invalid"));
    const file = fixture.config.sshConfig!;
    await writeFile(file, `Host dev gateway custom
  HostName ssh.invalid
  User fixture
  Port ${fixture.port}
Host gateway
  ProxyJump jump
Host custom
  ProxyCommand false
` + await readFile(file, "utf8"));
    for (const host of ["gateway", "custom"]) {
      expect((await resolveSshTarget(fixture.config, { host })).proxy).toBeUndefined();
    }
    for (const mode of ["http", "socks5h", "refusal"]) {
      socks = mode === "socks5h";
      refuse = mode === "refusal";
      const url = (socks ? "socks5h" : "http") + "://demo:secret@127.0.0.1:" + address.port;
      const child = Bun.spawn(["bun", "run", process.env.NEVERSSH_TEST_ENTRYPOINT ?? "src/index.ts",
        "doctor", "dev", "--config", fixture.configPath], {
        env: { ...process.env, all_proxy: url, no_proxy: "localhost" },
        stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect(out + err).not.toContain("secret");
      expect(code, err).toBe(refuse ? 1 : 0);
      if (!refuse) expect(JSON.parse(out).home).toBe(fixture.workspace);
      const endpoint = "ssh.invalid:" + fixture.port;
      expect(received.pop()).toBe(socks ? endpoint : "CONNECT " + endpoint + " HTTP/1.1");
    }
    // SFTP and the worker must both use the master's one proxied connection.
    socks = false;
    refuse = false;
    const runtime = new Runtime(fixture.config);
    const previous = { all_proxy: process.env.all_proxy, no_proxy: process.env.no_proxy };
    try {
      process.env.all_proxy = "http://127.0.0.1:" + address.port;
      process.env.no_proxy = "localhost";
      const connection = await runtime.ssh.connect({ host: "dev" });
      await runtime.ssh.sftp(connection.connection_id, ["pwd"]);
      expect(received).toEqual(["CONNECT ssh.invalid:" + fixture.port + " HTTP/1.1"]);
      expect(fixture.authentications).toBe(3);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await runtime.close();
    }
  } finally {
    proxy.close();
    await fixture.close();
  }
}, 30000);
