/** Read desktop settings on the MCP host only. Never export them to a worker. */
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { BlockList, isIP } from "node:net";

type Desktop = { http?: string; https?: string; socks?: string; bypass: string[] };

function server(protocol: string, host: string | undefined, port: string | undefined) {
  if (!host || !port || !/^\d+$/.test(port) || +port < 1 || +port > 65535) return undefined;
  if (isIP(host) === 6) host = `[${host}]`;
  if (!/^(?:[\w.-]+|\[[\da-f:]+\])$/i.test(host)) return undefined;
  return `${protocol}://${host}:${port}`;
}

export function macProxies(text: string): Desktop {
  const values = new Map(Array.from(text.matchAll(/^\s*(\w+)\s*:\s*(\S+)\s*$/gm), m => [m[1]!, m[2]!]));
  const except = /ExceptionsList\s*:\s*<array>\s*{([^}]*)}/.exec(text)?.[1] ?? "";
  const bypass = Array.from(except.matchAll(/\d+\s*:\s*(\S+)/g), m => m[1]!);
  if (values.get("ExcludeSimpleHostnames") === "1") bypass.push("<local>");
  const result: Desktop = { bypass };
  for (const kind of ["http", "https", "socks"] as const) {
    const key = kind.toUpperCase();
    if (values.get(key + "Enable") !== "1") continue;
    // macOS Secure Web Proxy denotes HTTP CONNECT for HTTPS destinations.
    const url = server(kind === "socks" ? "socks5h" : "http", values.get(key + "Proxy"), values.get(key + "Port"));
    if (url) result[kind] = url;
  }
  return result;
}

export function gnomeProxies(text: string): Desktop {
  if (!/^org\.gnome\.system\.proxy mode 'manual'$/m.test(text)) return { bypass: [] };
  const ignore = /^org\.gnome\.system\.proxy ignore-hosts (.*)$/m.exec(text)?.[1] ?? "";
  const result: Desktop = { bypass: Array.from(ignore.matchAll(/'([^']+)'/g), m => m[1]!) };
  const fields = new Map(Array.from(text.matchAll(/^org\.gnome\.system\.proxy\.(\w+) (host|port) '?([^'\s]+)'?$/gm),
    m => [m[1] + "." + m[2], m[3]!]));
  for (const kind of ["http", "https", "socks"] as const) {
    const url = server(kind === "socks" ? "socks5h" : "http", fields.get(kind + ".host"), fields.get(kind + ".port"));
    if (url) result[kind] = url;
  }
  return result;
}

function desktopProxy(): Desktop {
  const opts: ExecFileSyncOptionsWithStringEncoding = {
    encoding: "utf8", timeout: 1200, maxBuffer: 65536, stdio: ["ignore", "pipe", "ignore"],
  };
  try {
    if (process.platform === "darwin") return macProxies(execFileSync("/usr/sbin/scutil", ["--proxy"], opts));
    if (process.platform === "linux" && process.env.DBUS_SESSION_BUS_ADDRESS) {
      return gnomeProxies(execFileSync("gsettings", ["list-recursively", "org.gnome.system.proxy"], opts));
    }
  } catch { /* Desktop settings may be unavailable on headless hosts. */ }
  return { bypass: [] };
}

const stripBrackets = (host: string) => host.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");

function excluded(rule: string, host: string, port: number): boolean {
  if (rule === "*") return true;
  if (rule === "<local>") return !host.includes(".") && !isIP(host);
  const suffix = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rule);
  if (suffix && +suffix[2]! !== port) return false;
  const value = stripBrackets(suffix?.[1] ?? rule);
  if (value.includes("/")) {
    const [address = "", mask] = value.split("/");
    const version = isIP(address);
    if (!version || version !== isIP(host) || !mask || !/^\d+$/.test(mask) || +mask > (version === 4 ? 32 : 128)) return false;
    const list = new BlockList();
    const type = version === 4 ? "ipv4" : "ipv6";
    list.addSubnet(address, +mask, type);
    return list.check(host, type);
  }
  const domain = value.replace(/^\*?\./, "");
  return host === domain || host.endsWith("." + domain);
}

export function proxySettings(env: NodeJS.ProcessEnv, desktop: Desktop) {
  const http = env.http_proxy || env.HTTP_PROXY;
  const https = env.https_proxy || env.HTTPS_PROXY;
  const all = env.all_proxy || env.ALL_PROXY;
  const bypass = [...(env.no_proxy || env.NO_PROXY || "").split(","), ...desktop.bypass,
    "localhost", "127.0.0.0/8", "::1"].map(item => item.trim()).filter(Boolean);
  return {
    http: http || all || https || desktop.http || desktop.https || desktop.socks,
    https: https || all || http || desktop.https || desktop.http || desktop.socks,
    ssh: all || https || http || desktop.socks || desktop.https || desktop.http,
    bypass,
  };
}

// One host listing can resolve thousands of entries. Refresh between scans
// without polling or changing the route of an already established connection.
let desktop: { value: Desktop; expires: number } | undefined;
function settings() {
  if (!desktop || desktop.expires <= Date.now()) desktop = { value: desktopProxy(), expires: Date.now() + 15000 };
  return proxySettings(process.env, desktop.value);
}

/** Check the resolved server, so a short SSH alias does not hide an Internet host. */
export function sshProxy(host: string, port: number, config = settings()): string | undefined {
  const hostname = stripBrackets(host);
  if (!config.ssh || config.bypass.some(rule => excluded(rule, hostname, port))) return;
  return config.ssh;
}

/** Requests and the SDK's native WebSocket transport both read these variables.
 * SDK-specific overrides keep their normal precedence. */
export function inspireEnvironment(env: NodeJS.ProcessEnv, config = settings()): void {
  if (config.http) env.http_proxy = config.http;
  if (config.https) env.https_proxy = config.https;
  const rules = config.bypass.map(rule => rule.replace(/^\*\./, "."));
  env.no_proxy = rules.includes("*") ? "*" : [...new Set(rules)].join(",");
}
