/** OpenSSH invokes this same bundle as a stdio tunnel only for an auto-proxied master.
 * Keep the command constant. Neither endpoint nor credentials are shell input. */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { SocksClient } from "socks";

export const proxyCommand = 'ProxyCommand="$NEVERSSH_RUNTIME" "$NEVERSSH_ENTRY" --internal-ssh-proxy';

export function tunnelEnvironment(proxy: string, host: string, port: number) {
  const entry = import.meta.url.endsWith(".ts") ? new URL("../index.ts", import.meta.url) : import.meta.url;
  return {
    NEVERSSH_RUNTIME: process.execPath,
    NEVERSSH_ENTRY: fileURLToPath(entry),
    NEVERSSH_TUNNEL: JSON.stringify({ proxy, host, port }),
  };
}

const unbracket = (value: string) => value.replace(/^\[|\]$/g, "");

async function tunnel(proxy: URL, host: string, port: number): Promise<Socket> {
  const hostname = unbracket(proxy.hostname);
  const userId = decodeURIComponent(proxy.username);
  const password = decodeURIComponent(proxy.password);
  if (["socks5:", "socks5h:", "socks:"].includes(proxy.protocol)) {
    const result = await SocksClient.createConnection({
      command: "connect", timeout: 15000, destination: { host, port },
      proxy: { host: hostname, port: Number(proxy.port || 1080), type: 5, userId, password },
    });
    return result.socket;
  }
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") throw new Error();
  const authority = `${isIP(host) === 6 ? "[" + host + "]" : host}:${port}`;
  const headers: Record<string, string> = { Host: authority };
  if (userId || password) headers["Proxy-Authorization"] = "Basic " + Buffer.from(userId + ":" + password).toString("base64");
  const request = proxy.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname, port: proxy.port || undefined, method: "CONNECT", path: authority, headers,
      agent: false, maxHeaderSize: 16384, signal: AbortSignal.timeout(15000),
    });
    req.once("error", reject);
    req.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error());
        return;
      }
      // Proxies can deliver the first SSH banner in the same read as CONNECT.
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

export async function runProxyCommand(): Promise<void> {
  try {
    const { proxy, host, port } = JSON.parse(process.env.NEVERSSH_TUNNEL ?? "");
    delete process.env.NEVERSSH_TUNNEL;
    if (!/^[a-zA-Z0-9_.:\[\]%-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
    const stream = await tunnel(new URL(proxy.includes("://") ? proxy : "http://" + proxy), unbracket(host), port);
    process.stdin.on("error", () => stream.destroy());
    process.stdout.on("error", () => stream.destroy());
    stream.on("error", () => stream.destroy());
    stream.once("close", () => process.stdin.destroy());
    stream.pipe(process.stdout);
    process.stdin.pipe(stream);
  } catch {
    // Errors from URL parsers and proxy libraries may include credentials.
    console.error("NeverSSH: SSH proxy connection failed. Check the system proxy and NO_PROXY.");
    process.exitCode = 1;
  }
}
